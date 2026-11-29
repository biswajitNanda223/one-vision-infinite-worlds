import { AppError, newId } from "@ovw/common";
import type { Clock } from "@ovw/common";
import type { Catalog } from "./catalog.ts";
import type { SeatInventory } from "./inventory.ts";
import type { PaymentGateway } from "./payments.ts";
import type { Booking, Hold, Money } from "./types.ts";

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
  catalog: Catalog;
  inventory: SeatInventory;
  payments: PaymentGateway;
  clock: Clock;
  config?: BookingConfig;
}

export class BookingService {
  private readonly d: Required<Deps>;
  private readonly bookings = new Map<string, Booking>();
  /** `${userId}:${idempotencyKey}` -> in-flight/finished result. Stores the PROMISE so concurrent retries coalesce. */
  private readonly idempotent = new Map<
    string,
    { holdId: string; result: Promise<Booking> }
  >();

  constructor(deps: Deps) {
    this.d = { config: DEFAULT_CONFIG, ...deps };
  }

  /** Register a show's seats in inventory (done once when a show is scheduled). */
  async openShow(showId: string): Promise<void> {
    const show = this.d.catalog.getShow(showId);
    const screen = this.d.catalog.getScreen(show.screenId);
    await this.d.inventory.initShow(
      showId,
      screen.seats.map((s) => s.id),
    );
  }

  private priceOf(showId: string, seatIds: string[]): Money {
    const show = this.d.catalog.getShow(showId);
    const screen = this.d.catalog.getScreen(show.screenId);
    const byId = new Map(screen.seats.map((s) => [s.id, s]));
    return seatIds.reduce((sum, id) => {
      const seat = byId.get(id);
      if (!seat) throw new AppError("INVALID", `unknown seat ${id}`);
      return sum + show.priceByCategory[seat.category];
    }, 0);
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
    const show = this.d.catalog.getShow(input.showId);
    if (show.startsAt <= this.d.clock.now())
      throw new AppError("INVALID", "show already started");
    const amount = this.priceOf(input.showId, input.seatIds);
    const hold = await this.d.inventory.hold(
      input.showId,
      input.userId,
      input.seatIds,
      this.d.config.holdTtlMs,
    );
    return { ...hold, amount };
  }

  /** Step 2: pay. Safe to retry with the same idempotencyKey (network flaps, double-clicks). */
  checkout(input: {
    userId: string;
    holdId: string;
    idempotencyKey: string;
    paymentToken: string;
  }): Promise<Booking> {
    const key = `${input.userId}:${input.idempotencyKey}`;
    const existing = this.idempotent.get(key);
    if (existing) {
      if (existing.holdId !== input.holdId) {
        return Promise.reject(
          new AppError("INVALID", "idempotency key reused for a different hold"),
        );
      }
      return existing.result;
    }
    const result = this.runCheckout(input);
    this.idempotent.set(key, { holdId: input.holdId, result });
    // A failed attempt must not poison the key forever for transient failures.
    result.catch(() => {
      if (this.idempotent.get(key)?.result === result) this.idempotent.delete(key);
    });
    return result;
  }

  private async runCheckout(input: {
    userId: string;
    holdId: string;
    idempotencyKey: string;
    paymentToken: string;
  }): Promise<Booking> {
    const { inventory, payments, clock, config } = this.d;
    // 1. Freeze the hold so it cannot expire (and be sold to someone else) mid-payment.
    const hold = await inventory.beginPayment(
      input.holdId,
      input.userId,
      config.paymentGraceMs,
    );
    const amount = this.priceOf(hold.showId, hold.seatIds);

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

    // 3. Commit. If this fails AFTER money moved we must compensate with a refund.
    const bookingId = newId("bkg");
    try {
      await inventory.confirm(hold.id, bookingId);
    } catch (err) {
      await payments.refund(paymentRef, amount);
      throw err;
    }
    const booking: Booking = {
      id: bookingId,
      userId: input.userId,
      showId: hold.showId,
      seatIds: hold.seatIds,
      amount,
      status: "CONFIRMED",
      paymentRef,
      createdAt: clock.now(),
    };
    this.bookings.set(booking.id, booking);
    return booking;
  }

  getBooking(id: string, userId: string): Booking {
    const booking = this.bookings.get(id);
    if (!booking) throw new AppError("NOT_FOUND", `booking ${id} not found`);
    if (booking.userId !== userId) throw new AppError("FORBIDDEN", "not your booking");
    return booking;
  }

  async cancel(bookingId: string, userId: string): Promise<Booking> {
    const booking = this.getBooking(bookingId, userId);
    if (booking.status === "CANCELLED") return booking; // idempotent
    const show = this.d.catalog.getShow(booking.showId);
    if (show.startsAt <= this.d.clock.now())
      throw new AppError("INVALID", "show already started");
    booking.status = "CANCELLED";
    await this.d.inventory.releaseBooked(booking.showId, booking.seatIds, booking.id);
    await this.d.payments.refund(booking.paymentRef, booking.amount);
    return booking;
  }

  seatMap(showId: string) {
    return this.d.inventory.availability(showId);
  }
}
