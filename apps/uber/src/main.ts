import { createLogger, systemClock } from "@ovw/common";
import { createJsonServer } from "@ovw/http";
import { Redis } from "ioredis";
import { buildRouter } from "./api.ts";
import { DriverLocationIndex } from "./location-index.ts";
import type { DriverIndex } from "./location-index.ts";
import { RecordingNotifier } from "./notifier.ts";
import { SurgeTracker } from "./pricing.ts";
import { RedisDriverIndex } from "./redis-index.ts";
import { RideService } from "./ride-service.ts";

const log = createLogger({ service: "uber" });
const clock = systemClock;
const port = Number(process.env["PORT"] ?? 3002);
if (!Number.isInteger(port) || port < 0 || port > 65535)
  throw new Error(`invalid PORT "${process.env["PORT"]}"`);

const closers: (() => Promise<void>)[] = [];
let index: DriverIndex;
let ready: () => Promise<void> = async () => undefined;
const redisUrl = process.env["REDIS_URL"];
if (redisUrl) {
  const redis = new Redis(redisUrl);
  closers.push(async () => void (await redis.quit()));
  index = new RedisDriverIndex(redis);
  ready = async () => void (await redis.ping());
} else {
  index = new DriverLocationIndex();
}

const rides = new RideService({
  clock,
  index,
  surge: new SurgeTracker({ clock, index }),
  notifier: new RecordingNotifier(),
});

// Dispatch heartbeat: expires stale offers and moves trips to the next driver.
const guard = (name: string, fn: () => Promise<unknown>) => () =>
  void fn().catch((err: unknown) => log.error(`${name} failed`, { err: String(err) }));
const timers = [
  setInterval(
    guard("tick", () => rides.tick()),
    1_000,
  ),
  setInterval(
    guard("sweepDeadDrivers", () => rides.sweepDeadDrivers()),
    5_000,
  ),
];

const server = createJsonServer(buildRouter(rides, { ready }), { logger: log });
server.listen(port, () =>
  log.info("listening", { port, index: redisUrl ? "redis" : "memory" }),
);

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log.info("shutting down", { signal });
  for (const t of timers) clearInterval(t);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await Promise.allSettled(closers.map((close) => close()));
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
