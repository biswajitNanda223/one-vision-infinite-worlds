import { AppError, newId } from "@ovw/common";
import type { Clock } from "@ovw/common";
import type { CatalogReader } from "./catalog.ts";
import type { SeatInventory } from "./inventory.ts";
import type { PaymentGateway } from "./payments.ts";
import type { Booking, BookingSeat, Hold, Money } from "./types.ts";

export const MAX_SEATS_PER_BOOKING = 6;

export interface BookingConfig {
  holdTtlMs: number; // how long a user may sit on the seat-map before paying
  paymentGraceMs: number; // freeze window while the gateway call is in flight
}

export const DEFAULT_CONFIG: BookingConfig = {
  holdTtlMs: 5 * 60_000,
  paymentGraceMs: 2 * 60_000,
};

interface Deps {
  catalog: CatalogReader;
  inventory: SeatInventory;
  payments: PaymentGateway;
  clock: Clock;
  config?: BookingConfig;
}

interface CheckoutInput {
  userId: string;
  holdId: string;
  idempotencyKey: string;
  paymentToken: string;
}

export class BookingService {
  private readonly d: Required<Deps>;
  /**
   * `${userId}:${idempotencyKey}` -> in-flight result. Stores the PROMISE so concurrent retries
   * on THIS instance coalesce into one charge. Across instances the guarantee comes from the
   * store (idempotent confirm per hold, UNIQUE(user_id, idempotency_key)) and from the
   * gateway deduplicating on the same key.
   */
  private readonly inflight = new Map<
    string,
    { holdId: string; result: Promise<Booking> }
  >();

  constructor(deps: Deps) {
    this.d = { config: DEFAULT_CONFIG, ...deps };
  }

  /** Register a show's seats in inventory (done once when a show is scheduled). */
  async openShow(showId: string): Promise<void> {
    const show = await this.d.catalog.getShow(showId);
    const screen = await this.d.catalog.getScreen(show.screenId);
    await this.d.inventory.initShow(
      showId,
      screen.seats.map((s) => s.id),
    );
  }

  private async priceSeats(showId: string, seatIds: string[]): Promise<BookingSeat[]> {
    const show = await this.d.catalog.getShow(showId);
    const screen = await this.d.catalog.getScreen(show.screenId);
    const byId = new Map(screen.seats.map((s) => [s.id, s]));
    return seatIds.map((id) => {
      const seat = byId.get(id);
      if (!seat) throw new AppError("INVALID", `unknown seat ${id}`);
      return { seatId: id, price: show.priceByCategory[seat.category] };
    });
  }

  /** Step 1 of the funnel: user picks seats; we lock them for a few minutes. */
  async createHold(input: {
    userId: string;
    showId: string;
    seatIds: string[];
  }): Promise<Hold & { amount: Money }> {
    if (input.seatIds.length > MAX_SEATS_PER_BOOKING) {
      throw new AppError("INVALID", `at most ${MAX_SEATS_PER_BOOKING} seats per booking`);
    }
    const show = await this.d.catalog.getShow(input.showId);
    if (show.startsAt <= this.d.clock.now())
      throw new AppError("INVALID", "show already started");
    const seats = await this.priceSeats(input.showId, input.seatIds);
    const hold = await this.d.inventory.hold(
      input.showId,
      input.userId,
      input.seatIds,
      this.d.config.holdTtlMs,
    );
    return { ...hold, amount: seats.reduce((sum, s) => sum + s.price, 0) };
  }

  /** "Change seats": give the seats back before the hold expires. Only the holder may. */
  async releaseHold(userId: string, holdId: string): Promise<void> {
    await this.d.inventory.release(holdId, userId);
  }

  /** Step 2: pay. Safe to retry with the same idempotencyKey (network flaps, double-clicks). */
  checkout(input: CheckoutInput): Promise<Booking> {
    const key = `${input.userId}:${input.idempotencyKey}`;
    const existing = this.inflight.get(key);
    if (existing) {
      if (existing.holdId !== input.holdId) {
        return Promise.reject(
          new AppError("INVALID", "idempotency key reused for a different hold"),
        );
      }
      return existing.result;
    }
    const result = this.runCheckout(input);
    this.inflight.set(key, { holdId: input.holdId, result });
    // Only coalesce while running; the durable record is the booking itself.
    const clear = (): void => {
      if (this.inflight.get(key)?.result === result) this.inflight.delete(key);
    };
    result.then(clear, clear);
    return result;
  }

  private async runCheckout(input: CheckoutInput): Promise<Booking> {
    const { inventory, payments, clock, config } = this.d;

    // 0. A retry that arrives after the first attempt finished (or on another instance).
    const prior = await inventory.findBookingByHold(input.holdId);
    if (prior) {
      if (prior.userId !== input.userId) throw new AppError("FORBIDDEN", "not your hold");
      if (prior.idempotencyKey !== input.idempotencyKey) {
        throw new AppError("CONFLICT", "hold already converted to a booking");
      }
      return prior;
    }

    // 1. Freeze the hold so it cannot expire (and be sold to someone else) mid-payment.
    const hold = await inventory.beginPayment(
      input.holdId,
      input.userId,
      config.paymentGraceMs,
    );
    const seats = await this.priceSeats(hold.showId, hold.seatIds);
    const amount = seats.reduce((sum, s) => sum + s.price, 0);

    // 2. Charge. A decline releases the seats immediately (user can retry from scratch).
    let paymentRef: string;
    try {
      ({ paymentRef } = await payments.charge({
        amount,
        token: input.paymentToken,
        idempotencyKey: `${input.userId}:${input.idempotencyKey}`,
      }));
    } catch (err) {
      await inventory.release(hold.id);
      throw err;
    }

    // 3. Commit atomically (seats BOOKED + booking + payment + outbox). If this fails AFTER
    //    money moved we must compensate with a refund.
    try {
      return await inventory.confirm(hold.id, {
        id: newId("bkg"),
        userId: input.userId,
        showId: hold.showId,
        holdId: hold.id,
        seats,
        amount,
        status: "CONFIRMED",
        paymentRef,
        idempotencyKey: input.idempotencyKey,
        createdAt: clock.now(),
      });
    } catch (err) {
      await payments.refund(paymentRef, amount);
      throw err;
    }
  }

  async getBooking(id: string, userId: string): Promise<Booking> {
    const booking = await this.d.inventory.getBooking(id);
    if (!booking) throw new AppError("NOT_FOUND", `booking ${id} not found`);
    if (booking.userId !== userId) throw new AppError("FORBIDDEN", "not your booking");
    return booking;
  }

  async cancel(bookingId: string, userId: string): Promise<Booking> {
    const current = await this.getBooking(bookingId, userId);
    if (current.status === "CANCELLED") return current; // idempotent
    const show = await this.d.catalog.getShow(current.showId);
    if (show.startsAt <= this.d.clock.now())
      throw new AppError("INVALID", "show already started");
    const { booking, changed } = await this.d.inventory.cancelBooking(bookingId);
    // Only the call that actually flipped the state issues the refund (exactly once).
    if (changed) await this.d.payments.refund(booking.paymentRef, booking.amount);
    return booking;
  }

  seatMap(showId: string) {
    return this.d.inventory.availability(showId);
  }
}
