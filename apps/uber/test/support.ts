import { randomBytes } from "node:crypto";
import { ManualClock } from "@ovw/common";
import { Redis } from "ioredis";
import { DriverLocationIndex } from "../src/location-index.ts";
import type { DriverIndex } from "../src/location-index.ts";
import { RedisDriverIndex } from "../src/redis-index.ts";

export const PICKUP = { lat: 12.9755, lng: 77.6065 }; // MG Road, Bengaluru
export const DROPOFF = { lat: 12.9352, lng: 77.6245 }; // Koramangala
/** Move `km` north of a point (1 degree of latitude ~ 111.19 km). */
export const north = (p: { lat: number; lng: number }, km: number) => ({
  lat: p.lat + km / 111.19,
  lng: p.lng,
});

export interface IndexEnv {
  clock: ManualClock;
  index: DriverIndex;
  close(): Promise<void>;
}

export interface IndexBackend {
  name: "memory" | "redis";
  available: boolean;
  make(): Promise<IndexEnv>;
}

const REDIS_URL = process.env["REDIS_URL"];

export const indexBackends: IndexBackend[] = [
  {
    name: "memory",
    available: true,
    async make() {
      return {
        clock: new ManualClock(1_000_000),
        index: new DriverLocationIndex(),
        close: async () => undefined,
      };
    },
  },
  {
    name: "redis",
    available: Boolean(REDIS_URL),
    async make() {
      const redis = new Redis(REDIS_URL as string);
      const prefix = `ubertest:${randomBytes(6).toString("hex")}:`;
      return {
        clock: new ManualClock(1_000_000),
        index: new RedisDriverIndex(redis, { prefix }),
        async close() {
          const keys = await redis.keys(`${prefix}*`);
          if (keys.length) await redis.del(...keys);
          await redis.quit();
        },
      };
    },
  },
];
