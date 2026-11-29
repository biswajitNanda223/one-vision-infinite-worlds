import type { LatLng } from "@ovw/geo";
import type { Redis } from "ioredis";
import type { DriverIndex, IndexedDriver, Nearby } from "./location-index.ts";
import type { VehicleType } from "./types.ts";

const VEHICLES: VehicleType[] = ["AUTO", "MINI", "SEDAN"];

/**
 * Re-add or remove a driver from its GEO set when availability flips, using the last known
 * position stored in the driver's hash. One atomic step, so a concurrent location ping cannot
 * interleave between the read and the GEOADD.
 * KEYS: driverHash, geoPrefix   ARGV: available("1"|"0"), driverId
 */
const SET_AVAILABLE = `
local d = redis.call('HMGET', KEYS[1], 'lng', 'lat', 'type')
if not d[1] then return 0 end
local geo = KEYS[2] .. d[3]
if ARGV[1] == '1' then
  redis.call('GEOADD', geo, d[1], d[2], ARGV[2])
else
  redis.call('ZREM', geo, ARGV[2])
end
redis.call('HSET', KEYS[1], 'available', ARGV[1])
return 1
`;

/**
 * Live driver index on Redis GEO (a sorted set whose score is a 52-bit geohash).
 *
 *   uber:geo:<TYPE>      GEOADD / GEOSEARCH, AVAILABLE drivers only (busy drivers are removed)
 *   uber:driver:<id>     hash: lng, lat, type, available   (last known state, for re-adding)
 *   uber:seen            ZSET driverId -> last ping time   (liveness; evictStale scans it)
 *
 * GEOSEARCH does the ring/cell work and the exact radius filter server-side in O(N+log M),
 * which is why this is the recommended first production step before a custom sharded index.
 */
export class RedisDriverIndex implements DriverIndex {
  private readonly redis: Redis;
  private readonly p: string;

  constructor(redis: Redis, opts: { prefix?: string } = {}) {
    this.redis = redis;
    this.p = opts.prefix ?? "uber:";
    redis.defineCommand("uberSetAvailable", { numberOfKeys: 2, lua: SET_AVAILABLE });
  }

  private geo = (t: VehicleType): string => `${this.p}geo:${t}`;
  private hash = (id: string): string => `${this.p}driver:${id}`;
  private seen = (): string => `${this.p}seen`;

  async upsert(e: IndexedDriver, now: number): Promise<void> {
    const prev = await this.redis.hget(this.hash(e.driverId), "type");
    const m = this.redis.multi();
    // A driver cannot change vehicle type mid-session, but be safe if they re-register.
    if (prev && prev !== e.vehicleType) m.zrem(this.geo(prev as VehicleType), e.driverId);
    m.hset(this.hash(e.driverId), {
      lng: e.location.lng,
      lat: e.location.lat,
      type: e.vehicleType,
      available: e.available ? "1" : "0",
    });
    if (e.available)
      m.geoadd(this.geo(e.vehicleType), e.location.lng, e.location.lat, e.driverId);
    else m.zrem(this.geo(e.vehicleType), e.driverId);
    m.zadd(this.seen(), now, e.driverId);
    await m.exec();
  }

  async remove(driverId: string): Promise<void> {
    const type = await this.redis.hget(this.hash(driverId), "type");
    const m = this.redis.multi();
    if (type) m.zrem(this.geo(type as VehicleType), driverId);
    m.del(this.hash(driverId)).zrem(this.seen(), driverId);
    await m.exec();
  }

  async setAvailable(driverId: string, available: boolean): Promise<void> {
    await (this.redis as unknown as Record<string, (...a: string[]) => Promise<number>>)[
      "uberSetAvailable"
    ]!(this.hash(driverId), `${this.p}geo:`, available ? "1" : "0", driverId);
  }

  async nearby(
    origin: LatLng,
    radiusKm: number,
    vehicleType: VehicleType,
    limit: number,
  ): Promise<Nearby[]> {
    const rows = (await this.redis.call(
      "GEOSEARCH",
      this.geo(vehicleType),
      "FROMLONLAT",
      String(origin.lng),
      String(origin.lat),
      "BYRADIUS",
      String(radiusKm),
      "km",
      "ASC",
      "COUNT",
      String(limit),
      "WITHDIST",
    )) as [string, string][];
    return rows.map(([driverId, dist]) => ({ driverId, distanceKm: Number(dist) }));
  }

  async countAvailableNear(origin: LatLng, radiusKm: number): Promise<number> {
    const counts = await Promise.all(
      VEHICLES.map(async (t) => {
        const ids = (await this.redis.call(
          "GEOSEARCH",
          this.geo(t),
          "FROMLONLAT",
          String(origin.lng),
          String(origin.lat),
          "BYRADIUS",
          String(radiusKm),
          "km",
        )) as string[];
        return ids.length;
      }),
    );
    return counts.reduce((a, b) => a + b, 0);
  }

  async evictStale(now: number, maxAgeMs: number): Promise<string[]> {
    const candidates = await this.redis.zrangebyscore(
      this.seen(),
      "-inf",
      now - maxAgeMs,
    );
    const evicted: string[] = [];
    for (const id of candidates) {
      if ((await this.redis.hget(this.hash(id), "available")) === "1") {
        await this.remove(id);
        evicted.push(id);
      }
    }
    return evicted;
  }
}
