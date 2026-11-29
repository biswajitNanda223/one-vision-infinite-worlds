import { createLogger, systemClock } from "@ovw/common";
import { createJsonServer } from "@ovw/http";
import { Redis } from "ioredis";
import pg from "pg";
import { buildRouter } from "./api.ts";
import { BookingService } from "./booking-service.ts";
import type { CatalogReader } from "./catalog.ts";
import { loadConfig } from "./config.ts";
import { InMemorySeatInventory } from "./inventory.ts";
import type { SeatInventory } from "./inventory.ts";
import { FakePaymentGateway } from "./payments.ts";
import { PgCatalog } from "./pg/pg-catalog.ts";
import { PgSeatInventory } from "./pg/pg-inventory.ts";
import { RedisSeatInventory } from "./redis/redis-inventory.ts";
import { buildDemoCatalog } from "./seed.ts";

const log = createLogger({ service: "bookmyshow" });
const config = loadConfig();
const clock = systemClock;
const closers: (() => Promise<void>)[] = [];

let catalog: CatalogReader;
let inventory: SeatInventory;
let ready: () => Promise<void> = async () => undefined;

if (config.databaseUrl) {
  const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 20 });
  closers.push(() => pool.end());
  catalog = new PgCatalog(pool);
  ready = async () => void (await pool.query("SELECT 1"));
  inventory = new PgSeatInventory(pool, clock);
} else {
  catalog = buildDemoCatalog(clock.now() + 24 * 3600_000);
  inventory = new InMemorySeatInventory(clock);
}
if (config.backend === "redis") {
  const redis = new Redis(config.redisUrl as string);
  closers.push(async () => void (await redis.quit()));
  inventory = new RedisSeatInventory(redis, { clock });
  const dbReady = ready;
  ready = async () => {
    await dbReady();
    await redis.ping();
  };
}

const bookings = new BookingService({
  catalog,
  inventory,
  payments: new FakePaymentGateway(),
  clock,
});
// Open the demo show's inventory (idempotent: ON CONFLICT DO NOTHING / SADD).
await bookings
  .openShow("shw_1")
  .catch((e: unknown) => log.warn("openShow skipped", { err: String(e) }));

// Janitor for lapsed holds (correctness does not depend on it; it keeps state tidy).
const janitor = setInterval(() => {
  inventory
    .sweepExpired()
    .catch((err: unknown) => log.error("sweep failed", { err: String(err) }));
}, 30_000);

const server = createJsonServer(buildRouter({ catalog, bookings, clock, ready }), {
  logger: log,
});
server.listen(config.port, () =>
  log.info("listening", {
    port: config.port,
    backend: config.backend,
    db: Boolean(config.databaseUrl),
  }),
);

// Graceful shutdown: stop accepting, let in-flight requests finish, then close connections.
let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log.info("shutting down", { signal });
  clearInterval(janitor);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await Promise.allSettled(closers.map((close) => close()));
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
