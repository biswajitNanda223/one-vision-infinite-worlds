import { AppError, newId, systemClock } from "@ovw/common";
import type { Clock } from "@ovw/common";
import type { Pool, PoolClient } from "pg";
import { assertValidSeatIds } from "../inventory.ts";
import type { SeatInventory, SeatView } from "../inventory.ts";
import type { Booking, Hold, HoldStatus } from "../types.ts";
import { withTx } from "./tx.ts";

interface HoldRow {
  id: string;
  show_id: string;
  user_id: string;
  seat_ids: string[];
  status: HoldStatus;
  expires_at: Date;
}

const toHold = (r: HoldRow): Hold => ({
  id: r.id,
  showId: r.show_id,
  userId: r.user_id,
  seatIds: r.seat_ids,
  expiresAt: r.expires_at.getTime(),
  status: r.status,
});

interface BookingRow {
  id: string;
  user_id: string;
  show_id: string;
  hold_id: string;
  amount: string;
  status: "CONFIRMED" | "CANCELLED";
  payment_ref: string;
  idempotency_key: string;
  created_at: Date;
}

/**
 * Postgres seat inventory: the authoritative implementation.
 *
 * Concurrency design (see docs/system-design/bookmyshow/04-seat-locking.md):
 *  - hold() locks the candidate rows in a FIXED ORDER (ORDER BY seat_id FOR UPDATE), so two
 *    overlapping multi-seat requests queue on the first shared row instead of deadlocking.
 *  - The availability predicate is part of the locking query. After a blocked transaction
 *    wakes up, Postgres re-checks it against the committed row; the loser sees 0 rows and
 *    gets a 409. No SELECT-then-UPDATE gap exists.
 *  - Locks live for milliseconds (one short transaction), never for human payment time.
 *  - Time comes from an injected Clock so tests are deterministic. In production prefer
 *    one time source for all app servers (pass a clock backed by the DB, or keep NTP tight).
 */
export class PgSeatInventory implements SeatInventory {
  private readonly pool: Pool;
  private readonly clock: Clock;

  constructor(pool: Pool, clock: Clock = systemClock) {
    this.pool = pool;
    this.clock = clock;
  }

  private now(): Date {
    return new Date(this.clock.now());
  }

  async initShow(showId: string, seatIds: string[]): Promise<void> {
    await this.pool.query(
      `INSERT INTO show_seats (show_id, seat_id)
       SELECT $1, unnest($2::text[]) ON CONFLICT DO NOTHING`,
      [showId, seatIds],
    );
  }

  async availability(showId: string): Promise<SeatView[]> {
    const { rows } = await this.pool.query<{
      seat_id: string;
      status: SeatView["status"];
    }>(
      `SELECT seat_id,
              CASE WHEN status = 'HELD' AND hold_expires_at <= $2 THEN 'AVAILABLE' ELSE status END AS status
         FROM show_seats WHERE show_id = $1 ORDER BY seat_id`,
      [showId, this.now()],
    );
    if (rows.length === 0)
      throw new AppError("NOT_FOUND", `show ${showId} has no inventory`);
    return rows.map((r) => ({ seatId: r.seat_id, status: r.status }));
  }

  async hold(
    showId: string,
    userId: string,
    seatIds: string[],
    ttlMs: number,
  ): Promise<Hold> {
    assertValidSeatIds(seatIds);
    const now = this.now();
    const expiresAt = new Date(this.clock.now() + ttlMs);
    const holdId = newId("hld");

    const won = await withTx(this.pool, async (c) => {
      const locked = await c.query(
        `SELECT seat_id FROM show_seats
          WHERE show_id = $1 AND seat_id = ANY($2::text[])
            AND (status = 'AVAILABLE' OR (status = 'HELD' AND hold_expires_at <= $3))
          ORDER BY seat_id
            FOR UPDATE`,
        [showId, seatIds, now],
      );
      if (locked.rowCount !== seatIds.length) return false; // some seat taken/unknown: roll back
      await c.query(
        `UPDATE show_seats
            SET status = 'HELD', hold_id = $1, hold_user_id = $2, hold_expires_at = $3,
                booking_id = NULL, version = version + 1
          WHERE show_id = $4 AND seat_id = ANY($5::text[])`,
        [holdId, userId, expiresAt, showId, seatIds],
      );
      await c.query(
        `INSERT INTO holds (id, show_id, user_id, seat_ids, status, expires_at)
         VALUES ($1, $2, $3, $4, 'ACTIVE', $5)`,
        [holdId, showId, userId, seatIds, expiresAt],
      );
      return true;
    });

    if (!won) await this.explainFailedHold(showId, seatIds);
    return {
      id: holdId,
      showId,
      userId,
      seatIds: [...seatIds],
      expiresAt: expiresAt.getTime(),
      status: "ACTIVE",
    };
  }

  /** Turn "0 rows locked" into the precise error: no show / unknown seat / conflict. */
  private async explainFailedHold(showId: string, seatIds: string[]): Promise<never> {
    const { rows } = await this.pool.query<{ total: string; wanted: string }>(
      `SELECT count(*)::text AS total,
              count(*) FILTER (WHERE seat_id = ANY($2::text[]))::text AS wanted
         FROM show_seats WHERE show_id = $1`,
      [showId, seatIds],
    );
    const total = Number(rows[0]?.total ?? 0);
    const wanted = Number(rows[0]?.wanted ?? 0);
    if (total === 0) throw new AppError("NOT_FOUND", `show ${showId} has no inventory`);
    if (wanted < seatIds.length) throw new AppError("INVALID", "unknown seat in request");
    throw new AppError("CONFLICT", "one or more seats are not available");
  }

  /** Lock the hold row. Everything that changes a hold's state serialises on this lock. */
  private async lockHold(c: PoolClient, holdId: string): Promise<HoldRow> {
    const { rows } = await c.query<HoldRow>(
      "SELECT * FROM holds WHERE id = $1 FOR UPDATE",
      [holdId],
    );
    const row = rows[0];
    if (!row) throw new AppError("NOT_FOUND", `hold ${holdId} not found`);
    return row;
  }

  async beginPayment(holdId: string, userId: string, graceMs: number): Promise<Hold> {
    const outcome = await withTx(this.pool, async (c): Promise<Hold | AppError> => {
      const hold = await this.lockHold(c, holdId);
      if (hold.user_id !== userId)
        return new AppError("FORBIDDEN", "hold belongs to another user");
      const nowMs = this.clock.now();
      if (hold.status === "ACTIVE" && hold.expires_at.getTime() <= nowMs) {
        // Persist the EXPIRED marker (so we must COMMIT, not throw), then report it.
        await c.query("UPDATE holds SET status = 'EXPIRED' WHERE id = $1", [holdId]);
        return new AppError("EXPIRED", `hold ${holdId} is EXPIRED`);
      }
      if (hold.status !== "ACTIVE" && hold.status !== "PAYING") {
        return new AppError("EXPIRED", `hold ${holdId} is ${hold.status}`);
      }
      const newExpiry = new Date(Math.max(hold.expires_at.getTime(), nowMs + graceMs));
      await c.query("UPDATE holds SET status = 'PAYING', expires_at = $2 WHERE id = $1", [
        holdId,
        newExpiry,
      ]);
      await c.query(
        `UPDATE show_seats SET hold_expires_at = $2, version = version + 1
          WHERE show_id = $3 AND hold_id = $1 AND status = 'HELD'`,
        [holdId, newExpiry, hold.show_id],
      );
      return toHold({ ...hold, status: "PAYING", expires_at: newExpiry });
    });
    if (outcome instanceof AppError) throw outcome;
    return outcome;
  }

  async confirm(holdId: string, booking: Booking): Promise<Booking> {
    try {
      return await withTx(this.pool, async (c) => {
        const hold = await this.lockHold(c, holdId);
        if (hold.status === "CONFIRMED") {
          const existing = await this.loadBooking(c, "hold_id", holdId);
          if (existing) return existing; // idempotent retry
        }
        if (hold.status !== "PAYING") {
          throw new AppError("CONFLICT", `hold ${holdId} is not awaiting confirmation`);
        }
        const seatUpdate = await c.query(
          `UPDATE show_seats
              SET status = 'BOOKED', booking_id = $1, hold_id = NULL, hold_user_id = NULL,
                  hold_expires_at = NULL, version = version + 1
            WHERE show_id = $2 AND hold_id = $3 AND status = 'HELD'`,
          [booking.id, hold.show_id, holdId],
        );
        if (seatUpdate.rowCount !== hold.seat_ids.length) {
          throw new AppError("CONFLICT", "seats no longer held by this hold");
        }
        await c.query(
          `INSERT INTO bookings (id, user_id, show_id, hold_id, amount, status, payment_ref, idempotency_key, created_at)
           VALUES ($1, $2, $3, $4, $5, 'CONFIRMED', $6, $7, $8)`,
          [
            booking.id,
            booking.userId,
            hold.show_id,
            holdId,
            booking.amount,
            booking.paymentRef,
            booking.idempotencyKey,
            new Date(booking.createdAt),
          ],
        );
        for (const s of booking.seats) {
          await c.query(
            "INSERT INTO booking_seats (booking_id, show_id, seat_id, price) VALUES ($1, $2, $3, $4)",
            [booking.id, hold.show_id, s.seatId, s.price],
          );
        }
        await c.query(
          `INSERT INTO payments (id, booking_id, amount, status, idempotency_key)
           VALUES ($1, $2, $3, 'CAPTURED', $4)`,
          [
            booking.paymentRef,
            booking.id,
            booking.amount,
            `${booking.userId}:${booking.idempotencyKey}`,
          ],
        );
        await c.query("UPDATE holds SET status = 'CONFIRMED' WHERE id = $1", [holdId]);
        await this.outbox(c, "BookingConfirmed", booking.id, {
          bookingId: booking.id,
          userId: booking.userId,
          showId: hold.show_id,
          amount: booking.amount,
        });
        return { ...booking, showId: hold.show_id, holdId };
      });
    } catch (err) {
      // UNIQUE (user_id, idempotency_key) fired for a DIFFERENT hold.
      if ((err as { code?: string }).code === "23505") {
        throw new AppError("INVALID", "idempotency key reused for a different hold");
      }
      throw err;
    }
  }

  private async outbox(
    c: PoolClient,
    type: string,
    aggregateId: string,
    payload: object,
  ): Promise<void> {
    await c.query(
      "INSERT INTO outbox (aggregate, aggregate_id, type, payload) VALUES ('booking', $1, $2, $3)",
      [aggregateId, type, JSON.stringify(payload)],
    );
  }

  async release(holdId: string, userId?: string): Promise<void> {
    await withTx(this.pool, async (c) => {
      const { rows } = await c.query<HoldRow>(
        "SELECT * FROM holds WHERE id = $1 FOR UPDATE",
        [holdId],
      );
      const hold = rows[0];
      if (hold && userId !== undefined && hold.user_id !== userId) {
        throw new AppError("FORBIDDEN", "hold belongs to another user");
      }
      if (!hold || (hold.status !== "ACTIVE" && hold.status !== "PAYING")) return; // idempotent
      await c.query(
        `UPDATE show_seats
            SET status = 'AVAILABLE', hold_id = NULL, hold_user_id = NULL, hold_expires_at = NULL,
                version = version + 1
          WHERE show_id = $2 AND hold_id = $1 AND status = 'HELD'`,
        [holdId, hold.show_id],
      );
      await c.query("UPDATE holds SET status = 'RELEASED' WHERE id = $1", [holdId]);
    });
  }

  private async loadBooking(
    c: Pool | PoolClient,
    column: "id" | "hold_id",
    value: string,
  ): Promise<Booking | undefined> {
    const { rows } = await c.query<BookingRow>(
      `SELECT * FROM bookings WHERE ${column} = $1`,
      [value],
    );
    const row = rows[0];
    if (!row) return undefined;
    const seats = await c.query<{ seat_id: string; price: string }>(
      "SELECT seat_id, price FROM booking_seats WHERE booking_id = $1 ORDER BY seat_id",
      [row.id],
    );
    return {
      id: row.id,
      userId: row.user_id,
      showId: row.show_id,
      holdId: row.hold_id,
      seats: seats.rows.map((s) => ({ seatId: s.seat_id, price: Number(s.price) })),
      amount: Number(row.amount),
      status: row.status,
      paymentRef: row.payment_ref,
      idempotencyKey: row.idempotency_key,
      createdAt: row.created_at.getTime(),
    };
  }

  findBookingByHold(holdId: string): Promise<Booking | undefined> {
    return this.loadBooking(this.pool, "hold_id", holdId);
  }

  getBooking(bookingId: string): Promise<Booking | undefined> {
    return this.loadBooking(this.pool, "id", bookingId);
  }

  async cancelBooking(
    bookingId: string,
  ): Promise<{ booking: Booking; changed: boolean }> {
    const changed = await withTx(this.pool, async (c) => {
      const { rows } = await c.query<BookingRow>(
        "SELECT * FROM bookings WHERE id = $1 FOR UPDATE",
        [bookingId],
      );
      const row = rows[0];
      if (!row) throw new AppError("NOT_FOUND", `booking ${bookingId} not found`);
      if (row.status === "CANCELLED") return false;
      await c.query("UPDATE bookings SET status = 'CANCELLED' WHERE id = $1", [
        bookingId,
      ]);
      await c.query(
        `UPDATE show_seats
            SET status = 'AVAILABLE', booking_id = NULL, version = version + 1
          WHERE show_id = $2 AND booking_id = $1 AND status = 'BOOKED'`,
        [bookingId, row.show_id],
      );
      // The gateway refund is issued right after commit; reconciliation finalises REFUNDED.
      await c.query(
        "UPDATE payments SET status = 'REFUND_PENDING', updated_at = now() WHERE booking_id = $1",
        [bookingId],
      );
      await this.outbox(c, "BookingCancelled", bookingId, {
        bookingId,
        showId: row.show_id,
      });
      return true;
    });
    const booking = (await this.getBooking(bookingId)) as Booking;
    return { booking, changed };
  }

  async sweepExpired(): Promise<number> {
    return withTx(this.pool, async (c) => {
      const now = this.now();
      const expired = await c.query<{ id: string; show_id: string }>(
        `UPDATE holds SET status = 'EXPIRED'
          WHERE status = 'ACTIVE' AND expires_at <= $1 RETURNING id, show_id`,
        [now],
      );
      if (expired.rowCount) {
        await c.query(
          `UPDATE show_seats
              SET status = 'AVAILABLE', hold_id = NULL, hold_user_id = NULL, hold_expires_at = NULL,
                  version = version + 1
            WHERE status = 'HELD' AND hold_expires_at <= $2 AND hold_id = ANY($1::text[])`,
          [expired.rows.map((r) => r.id), now],
        );
      }
      return expired.rowCount ?? 0;
    });
  }
}
