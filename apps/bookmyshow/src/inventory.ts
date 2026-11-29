import { AppError, newId } from "@ovw/common";
import type { Clock } from "@ovw/common";
import type { Hold, SeatState } from "./types.ts";

export interface SeatView {
  seatId: string;
  status: "AVAILABLE" | "HELD" | "BOOKED";
}

/**
 * Port for the hot, contended part of the system.
 *
 * Contract every implementation must honour:
 *  - hold() is ALL-OR-NOTHING: if any requested seat is unavailable, no seat is held.
 *  - a seat is held by at most one live hold; a BOOKED seat is never re-held.
 *  - an expired hold behaves exactly like AVAILABLE, even before any sweeper runs.
 *
 * Production mappings (see docs/system-design/bookmyshow/04-seat-locking.md):
 *  - Postgres: conditional UPDATE ... WHERE status='AVAILABLE' OR hold_expires_at < now()
 *  - Redis:    one Lua script doing SET NX PX per seat, rolled back on first failure
 */
export interface SeatInventory {
  initShow(showId: string, seatIds: string[]): Promise<void>;
  availability(showId: string): Promise<SeatView[]>;
  hold(showId: string, userId: string, seatIds: string[], ttlMs: number): Promise<Hold>;
  /** Freeze a live hold so it cannot expire while the payment is in flight. */
  beginPayment(holdId: string, userId: string, graceMs: number): Promise<Hold>;
  confirm(holdId: string, bookingId: string): Promise<void>;
  release(holdId: string): Promise<void>;
  /** Cancellation of a confirmed booking: BOOKED -> AVAILABLE. */
  releaseBooked(showId: string, seatIds: string[], bookingId: string): Promise<void>;
  /** Janitor: marks lapsed holds EXPIRED. Correctness never depends on it. */
  sweepExpired(): Promise<number>;
}

export class InMemorySeatInventory implements SeatInventory {
  private readonly shows = new Map<string, Map<string, SeatState>>();
  private readonly holds = new Map<string, Hold>();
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

  // NOTE: the body below has no `await`, so it runs atomically on Node's single
  // thread. A real store must get the same guarantee from a transaction or Lua.
  async hold(
    showId: string,
    userId: string,
    seatIds: string[],
    ttlMs: number,
  ): Promise<Hold> {
    const seats = this.seatsOf(showId);
    if (seatIds.length === 0) throw new AppError("INVALID", "no seats requested");
    if (new Set(seatIds).size !== seatIds.length)
      throw new AppError("INVALID", "duplicate seats");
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

  async confirm(holdId: string, bookingId: string): Promise<void> {
    const hold = this.holds.get(holdId);
    if (!hold || hold.status !== "PAYING") {
      throw new AppError("CONFLICT", `hold ${holdId} is not awaiting confirmation`);
    }
    const seats = this.seatsOf(hold.showId);
    for (const id of hold.seatIds) seats.set(id, { status: "BOOKED", bookingId });
    hold.status = "CONFIRMED";
  }

  async release(holdId: string): Promise<void> {
    const hold = this.holds.get(holdId);
    if (!hold || (hold.status !== "ACTIVE" && hold.status !== "PAYING")) return; // idempotent
    const seats = this.seatsOf(hold.showId);
    for (const id of hold.seatIds) {
      const s = seats.get(id);
      if (s?.status === "HELD" && s.holdId === holdId)
        seats.set(id, { status: "AVAILABLE" });
    }
    hold.status = "RELEASED";
  }

  async releaseBooked(
    showId: string,
    seatIds: string[],
    bookingId: string,
  ): Promise<void> {
    const seats = this.seatsOf(showId);
    for (const id of seatIds) {
      const s = seats.get(id);
      if (s?.status === "BOOKED" && s.bookingId === bookingId)
        seats.set(id, { status: "AVAILABLE" });
    }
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
