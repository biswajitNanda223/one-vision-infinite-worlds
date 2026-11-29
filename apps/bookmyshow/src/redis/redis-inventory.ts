import { AppError, newId, systemClock } from "@ovw/common";
import type { Clock } from "@ovw/common";
import type { Redis } from "ioredis";
import { assertValidSeatIds } from "../inventory.ts";
import type { SeatInventory, SeatView } from "../inventory.ts";
import type { Booking, Hold } from "../types.ts";
import { BEGIN_PAYMENT, CANCEL, CONFIRM, EXPIRE, HOLD, RELEASE } from "./scripts.ts";

type Script = (...args: (string | number)[]) => Promise<string[] | number>;

/**
 * Redis seat inventory for the "one very hot show" case (~100k holds/s per shard).
 * Atomicity comes from Lua scripts (see scripts.ts); expiry is lazy, like SQL.
 *
 * Trade-off vs Postgres: Redis is not the system of record. In production the Redis hold
 * tier is paired with Postgres as the final authority at confirm, and rebuilt from Postgres
 * after a Redis loss (worst case: holds are forgotten and a user is told their seat is gone).
 * This class implements the full contract so it can be tested head-to-head with Postgres.
 */
export class RedisSeatInventory implements SeatInventory {
  private readonly redis: Redis;
  private readonly clock: Clock;
  private readonly p: string;
  private readonly scripts: Record<
    "hold" | "begin" | "confirm" | "release" | "cancel" | "expire",
    Script
  >;

  constructor(redis: Redis, opts: { clock?: Clock; prefix?: string } = {}) {
    this.redis = redis;
    this.clock = opts.clock ?? systemClock;
    this.p = opts.prefix ?? "bms:";
    const def = (name: string, numberOfKeys: number, lua: string): Script => {
      redis.defineCommand(name, { numberOfKeys, lua });
      return (...args) => (redis as unknown as Record<string, Script>)[name]!(...args);
    };
    this.scripts = {
      hold: def("bmsHold", 4, HOLD),
      begin: def("bmsBeginPayment", 3, BEGIN_PAYMENT),
      confirm: def("bmsConfirm", 5, CONFIRM),
      release: def("bmsRelease", 3, RELEASE),
      cancel: def("bmsCancel", 2, CANCEL),
      expire: def("bmsExpire", 3, EXPIRE),
    };
  }

  private inv = (show: string): string => `${this.p}inv:${show}`;
  private seatSet = (show: string): string => `${this.p}seats:${show}`;
  private holdKey = (id: string): string => `${this.p}hold:${id}`;
  private bookingKey = (id: string): string => `${this.p}booking:${id}`;
  private idemKey = (user: string, key: string): string => `${this.p}idem:${user}:${key}`;
  private expiryZ = (): string => `${this.p}holds:expiry`;

  async initShow(showId: string, seatIds: string[]): Promise<void> {
    await this.redis
      .multi()
      .del(this.inv(showId), this.seatSet(showId))
      .sadd(this.seatSet(showId), ...seatIds)
      .exec();
  }

  async availability(showId: string): Promise<SeatView[]> {
    const [seats, cells] = await Promise.all([
      this.redis.smembers(this.seatSet(showId)),
      this.redis.hgetall(this.inv(showId)),
    ]);
    if (seats.length === 0)
      throw new AppError("NOT_FOUND", `show ${showId} has no inventory`);
    const now = this.clock.now();
    return seats.sort().map((seatId) => {
      const cell = cells[seatId];
      let status: SeatView["status"] = "AVAILABLE";
      if (cell?.startsWith("B|")) status = "BOOKED";
      else if (cell && Number(cell.split("|")[2]) > now) status = "HELD";
      return { seatId, status };
    });
  }

  async hold(
    showId: string,
    userId: string,
    seatIds: string[],
    ttlMs: number,
  ): Promise<Hold> {
    assertValidSeatIds(seatIds);
    const id = newId("hld");
    const now = this.clock.now();
    const expiresAt = now + ttlMs;
    const res = (await this.scripts.hold(
      this.inv(showId),
      this.seatSet(showId),
      this.holdKey(id),
      this.expiryZ(),
      now,
      expiresAt,
      id,
      userId,
      showId,
      ...seatIds,
    )) as string[];
    this.throwIfError(res, `show ${showId} has no inventory`);
    return { id, showId, userId, seatIds: [...seatIds], expiresAt, status: "ACTIVE" };
  }

  private throwIfError(res: string[], notFound: string): void {
    switch (res[0]) {
      case "OK":
      case "EXISTING":
        return;
      case "NOT_FOUND":
        throw new AppError("NOT_FOUND", notFound);
      case "INVALID":
        throw new AppError("INVALID", `unknown seat ${res[1] ?? ""}`);
      case "CONFLICT":
        throw new AppError("CONFLICT", `seat ${res[1] ?? ""} is not available`);
      case "FORBIDDEN":
        throw new AppError("FORBIDDEN", "hold belongs to another user");
      case "EXPIRED":
        throw new AppError("EXPIRED", `hold is ${res[1] ?? "EXPIRED"}`);
      case "IDEM_CONFLICT":
        throw new AppError("INVALID", "idempotency key reused for a different hold");
      default:
        throw new Error(`unexpected script reply: ${res.join(",")}`);
    }
  }

  async beginPayment(holdId: string, userId: string, graceMs: number): Promise<Hold> {
    // The script needs the show's inventory hash, so resolve the show first (immutable per hold).
    const show = await this.redis.hget(this.holdKey(holdId), "show");
    if (!show) throw new AppError("NOT_FOUND", `hold ${holdId} not found`);
    const res = (await this.scripts.begin(
      this.holdKey(holdId),
      this.inv(show),
      this.expiryZ(),
      this.clock.now(),
      userId,
      graceMs,
      holdId,
    )) as string[];
    this.throwIfError(res, `hold ${holdId} not found`);
    return {
      id: holdId,
      showId: res[1] as string,
      userId: res[2] as string,
      seatIds: (res[3] as string).split(","),
      expiresAt: Number(res[4]),
      status: "PAYING",
    };
  }

  async confirm(holdId: string, booking: Booking): Promise<Booking> {
    const show = await this.redis.hget(this.holdKey(holdId), "show");
    if (!show) throw new AppError("NOT_FOUND", `hold ${holdId} not found`);
    const stored: Booking = { ...booking, showId: show, holdId };
    const res = (await this.scripts.confirm(
      this.holdKey(holdId),
      this.inv(show),
      this.bookingKey(booking.id),
      this.expiryZ(),
      this.idemKey(booking.userId, booking.idempotencyKey),
      holdId,
      booking.id,
      JSON.stringify(stored),
    )) as string[];
    if (res[0] === "EXISTING") {
      const existing = await this.getBooking(res[1] as string);
      if (existing) return existing;
    }
    if (res[0] === "CONFLICT") {
      throw new AppError("CONFLICT", `hold ${holdId} is not awaiting confirmation`);
    }
    this.throwIfError(res, `hold ${holdId} not found`);
    return stored;
  }

  async release(holdId: string, userId?: string): Promise<void> {
    const show = await this.redis.hget(this.holdKey(holdId), "show");
    if (!show) return;
    const res = await this.scripts.release(
      this.holdKey(holdId),
      this.inv(show),
      this.expiryZ(),
      holdId,
      userId ?? "",
    );
    if (res === -1) throw new AppError("FORBIDDEN", "hold belongs to another user");
  }

  async getBooking(bookingId: string): Promise<Booking | undefined> {
    const [json, status] = await this.redis.hmget(
      this.bookingKey(bookingId),
      "json",
      "status",
    );
    if (!json) return undefined;
    return { ...(JSON.parse(json) as Booking), status: status as Booking["status"] };
  }

  async findBookingByHold(holdId: string): Promise<Booking | undefined> {
    const id = await this.redis.hget(this.holdKey(holdId), "booking");
    return id ? this.getBooking(id) : undefined;
  }

  async cancelBooking(
    bookingId: string,
  ): Promise<{ booking: Booking; changed: boolean }> {
    const booking = await this.getBooking(bookingId);
    if (!booking) throw new AppError("NOT_FOUND", `booking ${bookingId} not found`);
    const res = (await this.scripts.cancel(
      this.bookingKey(bookingId),
      this.inv(booking.showId),
      bookingId,
      booking.seats.map((s) => s.seatId).join(","),
    )) as string[];
    const changed = res[0] === "CHANGED";
    return { booking: { ...booking, status: "CANCELLED" }, changed };
  }

  async sweepExpired(): Promise<number> {
    const due = await this.redis.zrangebyscore(this.expiryZ(), "-inf", this.clock.now());
    let n = 0;
    for (const holdId of due) {
      const show = await this.redis.hget(this.holdKey(holdId), "show");
      if (!show) continue;
      n += (await this.scripts.expire(
        this.holdKey(holdId),
        this.inv(show),
        this.expiryZ(),
        this.clock.now(),
        holdId,
      )) as number;
    }
    return n;
  }
}
