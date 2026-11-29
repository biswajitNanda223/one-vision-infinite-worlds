import { AppError, newId } from "@ovw/common";
import type { Clock } from "@ovw/common";
import type { Booking, Hold, SeatState } from "./types.ts";

export interface SeatView {
  seatId: string;
  status: "AVAILABLE" | "HELD" | "BOOKED";
}

/** Seat ids are labels like "A1". Restricted so they are safe in keys and delimiters. */
const SEAT_ID = /^[A-Za-z0-9_-]{1,16}$/;

export function assertValidSeatIds(seatIds: string[]): void {
  if (seatIds.length === 0) throw new AppError("INVALID", "no seats requested");
  if (new Set(seatIds).size !== seatIds.length)
    throw new AppError("INVALID", "duplicate seats");
  for (const id of seatIds) {
    if (!SEAT_ID.test(id)) throw new AppError("INVALID", `invalid seat id ${id}`);
  }
}

/**
 * Port for the hot, contended part of the system. Three implementations satisfy the SAME
 * contract suite (test/inventory.contract.test.ts): in-memory, Postgres, Redis+Lua.
 *
 * The contract:
 *  - hold() is ALL-OR-NOTHING: if any requested seat is unavailable, no seat is held.
 *  - a seat is held by at most one live hold; a BOOKED seat is never re-held.
 *  - an expired hold behaves exactly like AVAILABLE, even before any sweeper runs.
 *  - confirm() persists the booking ATOMICALLY with the seat state change, and is
 *    idempotent per hold (a retry returns the original booking).
 *  - cancelBooking() is idempotent and reports whether this call did the cancelling.
 *
 * Error codes: NOT_FOUND (unknown show/hold/booking), INVALID (unknown seat, bad input),
 * CONFLICT (seat taken, wrong hold state), EXPIRED (hold lapsed), FORBIDDEN (wrong user).
 */
export interface SeatInventory {
  initShow(showId: string, seatIds: string[]): Promise<void>;
  availability(showId: string): Promise<SeatView[]>;
  hold(showId: string, userId: string, seatIds: string[], ttlMs: number): Promise<Hold>;
  /** Freeze a live hold so it cannot expire while the payment is in flight. */
  beginPayment(holdId: string, userId: string, graceMs: number): Promise<Hold>;
  confirm(holdId: string, booking: Booking): Promise<Booking>;
  /** Idempotent. If `userId` is given it must own the hold (FORBIDDEN otherwise). */
  release(holdId: string, userId?: string): Promise<void>;
  findBookingByHold(holdId: string): Promise<Booking | undefined>;
  getBooking(bookingId: string): Promise<Booking | undefined>;
  cancelBooking(bookingId: string): Promise<{ booking: Booking; changed: boolean }>;
  /** Janitor: marks lapsed holds EXPIRED. Correctness never depends on it. */
  sweepExpired(): Promise<number>;
}

export class InMemorySeatInventory implements SeatInventory {
  private readonly shows = new Map<string, Map<string, SeatState>>();
  private readonly holds = new Map<string, Hold>();
  private readonly bookings = new Map<string, Booking>();
  private readonly bookingByHold = new Map<string, string>();
  private readonly bookingByKey = new Map<string, string>();
  private readonly clock: Clock;

  constructor(clock: Clock) {
    this.clock = clock;
  }

  async initShow(showId: string, seatIds: string[]): Promise<void> {
    const seats = new Map<string, SeatState>();
    for (const id of seatIds) seats.set(id, { status: "AVAILABLE" });
    this.shows.set(showId, seats);
  }

  /** Lazy expiry: the single place that decides what a seat "really" is now. */
  private live(state: SeatState): SeatState {
    if (state.status === "HELD" && state.expiresAt <= this.clock.now()) {
      return { status: "AVAILABLE" };
    }
    return state;
  }

  private seatsOf(showId: string): Map<string, SeatState> {
    const seats = this.shows.get(showId);
    if (!seats) throw new AppError("NOT_FOUND", `show ${showId} has no inventory`);
    return seats;
  }

  async availability(showId: string): Promise<SeatView[]> {
    const out: SeatView[] = [];
    for (const [seatId, raw] of this.seatsOf(showId)) {
      out.push({ seatId, status: this.live(raw).status });
    }
    return out;
  }

  // NOTE: no `await` inside the body, so it runs atomically on Node's single thread.
  // The Postgres and Redis implementations get the same guarantee from a transaction / Lua.
  async hold(
    showId: string,
    userId: string,
    seatIds: string[],
    ttlMs: number,
  ): Promise<Hold> {
    const seats = this.seatsOf(showId);
    assertValidSeatIds(seatIds);
    for (const id of seatIds) {
      const state = seats.get(id);
      if (!state) throw new AppError("INVALID", `unknown seat ${id}`);
      if (this.live(state).status !== "AVAILABLE") {
        throw new AppError("CONFLICT", `seat ${id} is not available`);
      }
    }
    const hold: Hold = {
      id: newId("hld"),
      showId,
      userId,
      seatIds: [...seatIds],
      expiresAt: this.clock.now() + ttlMs,
      status: "ACTIVE",
    };
    for (const id of seatIds) {
      seats.set(id, {
        status: "HELD",
        holdId: hold.id,
        userId,
        expiresAt: hold.expiresAt,
      });
    }
    this.holds.set(hold.id, hold);
    return { ...hold };
  }

  private liveHold(holdId: string, userId?: string): Hold {
    const hold = this.holds.get(holdId);
    if (!hold) throw new AppError("NOT_FOUND", `hold ${holdId} not found`);
    if (userId !== undefined && hold.userId !== userId) {
      throw new AppError("FORBIDDEN", "hold belongs to another user");
    }
    const lapsed = hold.status === "ACTIVE" && hold.expiresAt <= this.clock.now();
    if (lapsed) hold.status = "EXPIRED";
    if (hold.status !== "ACTIVE" && hold.status !== "PAYING") {
      throw new AppError("EXPIRED", `hold ${holdId} is ${hold.status}`);
    }
    return hold;
  }

  async beginPayment(holdId: string, userId: string, graceMs: number): Promise<Hold> {
    const hold = this.liveHold(holdId, userId);
    hold.status = "PAYING";
    hold.expiresAt = Math.max(hold.expiresAt, this.clock.now() + graceMs);
    const seats = this.seatsOf(hold.showId);
    for (const id of hold.seatIds) {
      seats.set(id, { status: "HELD", holdId, userId, expiresAt: hold.expiresAt });
    }
    return { ...hold };
  }

  async confirm(holdId: string, booking: Booking): Promise<Booking> {
    const hold = this.holds.get(holdId);
    if (!hold) throw new AppError("NOT_FOUND", `hold ${holdId} not found`);
    const prior = this.bookingByHold.get(holdId);
    if (hold.status === "CONFIRMED" && prior)
      return { ...(this.bookings.get(prior) as Booking) };
    if (hold.status !== "PAYING") {
      throw new AppError("CONFLICT", `hold ${holdId} is not awaiting confirmation`);
    }
    const keyId = `${booking.userId}:${booking.idempotencyKey}`;
    if (this.bookingByKey.has(keyId)) {
      throw new AppError("INVALID", "idempotency key reused for a different hold");
    }
    const seats = this.seatsOf(hold.showId);
    for (const id of hold.seatIds)
      seats.set(id, { status: "BOOKED", bookingId: booking.id });
    hold.status = "CONFIRMED";
    const stored: Booking = { ...booking, seats: booking.seats.map((s) => ({ ...s })) };
    this.bookings.set(stored.id, stored);
    this.bookingByHold.set(holdId, stored.id);
    this.bookingByKey.set(keyId, stored.id);
    return { ...stored };
  }

  async release(holdId: string, userId?: string): Promise<void> {
    const hold = this.holds.get(holdId);
    if (hold && userId !== undefined && hold.userId !== userId) {
      throw new AppError("FORBIDDEN", "hold belongs to another user");
    }
    if (!hold || (hold.status !== "ACTIVE" && hold.status !== "PAYING")) return; // idempotent
    const seats = this.seatsOf(hold.showId);
    for (const id of hold.seatIds) {
      const s = seats.get(id);
      if (s?.status === "HELD" && s.holdId === holdId)
        seats.set(id, { status: "AVAILABLE" });
    }
    hold.status = "RELEASED";
  }

  async findBookingByHold(holdId: string): Promise<Booking | undefined> {
    const id = this.bookingByHold.get(holdId);
    return id ? { ...(this.bookings.get(id) as Booking) } : undefined;
  }

  async getBooking(bookingId: string): Promise<Booking | undefined> {
    const b = this.bookings.get(bookingId);
    return b ? { ...b } : undefined;
  }

  async cancelBooking(
    bookingId: string,
  ): Promise<{ booking: Booking; changed: boolean }> {
    const booking = this.bookings.get(bookingId);
    if (!booking) throw new AppError("NOT_FOUND", `booking ${bookingId} not found`);
    if (booking.status === "CANCELLED")
      return { booking: { ...booking }, changed: false };
    booking.status = "CANCELLED";
    const seats = this.seatsOf(booking.showId);
    for (const { seatId } of booking.seats) {
      const s = seats.get(seatId);
      if (s?.status === "BOOKED" && s.bookingId === bookingId) {
        seats.set(seatId, { status: "AVAILABLE" });
      }
    }
    return { booking: { ...booking }, changed: true };
  }

  async sweepExpired(): Promise<number> {
    let n = 0;
    for (const hold of this.holds.values()) {
      if (hold.status === "ACTIVE" && hold.expiresAt <= this.clock.now()) {
        const seats = this.seatsOf(hold.showId);
        for (const id of hold.seatIds) {
          const s = seats.get(id);
          if (s?.status === "HELD" && s.holdId === hold.id)
            seats.set(id, { status: "AVAILABLE" });
        }
        hold.status = "EXPIRED";
        n++;
      }
    }
    return n;
  }
}
