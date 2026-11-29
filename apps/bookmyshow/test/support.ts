import { randomBytes } from "node:crypto";
import { ManualClock } from "@ovw/common";
import { Redis } from "ioredis";
import pg from "pg";
import { migrate } from "../db/migrate.ts";
import type { CatalogReader } from "../src/catalog.ts";
import { InMemorySeatInventory } from "../src/inventory.ts";
import type { SeatInventory } from "../src/inventory.ts";
import { PgCatalog, seedCatalog } from "../src/pg/pg-catalog.ts";
import { PgSeatInventory } from "../src/pg/pg-inventory.ts";
import { RedisSeatInventory } from "../src/redis/redis-inventory.ts";
import { buildDemoCatalog } from "../src/seed.ts";
import type { Booking, Hold } from "../src/types.ts";

/** One isolated world per test: its own clock, inventory, and (for pg/redis) schema / key prefix. */
export interface Env {
  clock: ManualClock;
  inv: SeatInventory;
  /** Make a show exist with these seats (catalog rows are inserted where the backend needs them). */
  prepareShow(showId: string, seatIds: string[]): Promise<void>;
  /** The demo catalog (show `shw_1`, 40 seats) starting at `startsAt`. */
  catalog(startsAt: number): Promise<CatalogReader>;
  close(): Promise<void>;
}

export interface Backend {
  name: "memory" | "pg" | "redis";
  available: boolean;
  make(): Promise<Env>;
}

const DATABASE_URL = process.env["DATABASE_URL"];
const REDIS_URL = process.env["REDIS_URL"];

const memory: Backend = {
  name: "memory",
  available: true,
  async make() {
    const clock = new ManualClock(1_000_000);
    const inv = new InMemorySeatInventory(clock);
    return {
      clock,
      inv,
      prepareShow: (id, seats) => inv.initShow(id, seats),
      catalog: async (startsAt) => buildDemoCatalog(startsAt),
      close: async () => undefined,
    };
  },
};

const pgBackend: Backend = {
  name: "pg",
  available: Boolean(DATABASE_URL),
  async make() {
    const schema = `t_${randomBytes(6).toString("hex")}`;
    const admin = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const pool = new pg.Pool({
      connectionString: DATABASE_URL,
      max: 12,
      options: `-c search_path=${schema},public`,
    });
    await migrate(pool);
    const clock = new ManualClock(1_000_000);
    const inv = new PgSeatInventory(pool, clock);
    let n = 0;
    return {
      clock,
      inv,
      async prepareShow(showId, seatIds) {
        const k = `${showId}_${++n}`;
        await pool.query(
          "INSERT INTO cities (id, name, tz) VALUES ('c', 'c', 'UTC') ON CONFLICT DO NOTHING",
        );
        await pool.query(
          "INSERT INTO theatres (id, city_id, name) VALUES ('t', 'c', 't') ON CONFLICT DO NOTHING",
        );
        await pool.query(
          "INSERT INTO movies (id, title, language, duration_min) VALUES ('m', 'm', 'EN', 100) ON CONFLICT DO NOTHING",
        );
        await pool.query(
          "INSERT INTO screens (id, theatre_id, name) VALUES ($1, 't', $1)",
          [k],
        );
        await pool.query(
          "INSERT INTO shows (id, movie_id, screen_id, starts_at, ends_at) VALUES ($1, 'm', $2, now(), now() + interval '2 hours')",
          [showId, k],
        );
        await inv.initShow(showId, seatIds);
      },
      async catalog(startsAt) {
        await seedCatalog(pool, buildDemoCatalog(startsAt));
        return new PgCatalog(pool);
      },
      async close() {
        await pool.end();
        await admin.query(`DROP SCHEMA ${schema} CASCADE`);
        await admin.end();
      },
    };
  },
};

const redisBackend: Backend = {
  name: "redis",
  available: Boolean(REDIS_URL),
  async make() {
    const redis = new Redis(REDIS_URL as string);
    const prefix = `bmstest:${randomBytes(6).toString("hex")}:`;
    const clock = new ManualClock(1_000_000);
    const inv = new RedisSeatInventory(redis, { clock, prefix });
    return {
      clock,
      inv,
      prepareShow: (id, seats) => inv.initShow(id, seats),
      catalog: async (startsAt) => buildDemoCatalog(startsAt),
      async close() {
        const keys = await redis.keys(`${prefix}*`);
        if (keys.length) await redis.del(...keys);
        await redis.quit();
      },
    };
  },
};

export const backends: Backend[] = [memory, pgBackend, redisBackend];

let counter = 0;
export const uniqueShowId = (): string => `shw_t${Date.now().toString(36)}${++counter}`;

/** A booking record as the service would build it for a hold. */
export function bookingFor(hold: Hold, id: string, key: string): Booking {
  return {
    id,
    userId: hold.userId,
    showId: hold.showId,
    holdId: hold.id,
    seats: hold.seatIds.map((seatId) => ({ seatId, price: 10_000 })),
    amount: hold.seatIds.length * 10_000,
    status: "CONFIRMED",
    paymentRef: `pay_${id}`,
    idempotencyKey: key,
    createdAt: 1_000_000,
  };
}
