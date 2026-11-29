import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { haversineKm } from "@ovw/geo";
import { PICKUP as MG_ROAD, indexBackends, north } from "./support.ts";
import type { IndexEnv } from "./support.ts";

for (const backend of indexBackends) {
  describe(`DriverIndex contract: ${backend.name}`, { skip: !backend.available }, () => {
    async function withIndex(fn: (env: IndexEnv) => Promise<void>): Promise<void> {
      const env = await backend.make();
      try {
        await fn(env);
      } finally {
        await env.close();
      }
    }
    const entry = (
      driverId: string,
      km: number,
      vehicleType: "MINI" | "AUTO" = "MINI",
      available = true,
    ) => ({
      driverId,
      location: north(MG_ROAD, km),
      vehicleType,
      available,
    });

    test("nearby returns only drivers inside the radius, nearest first", () =>
      withIndex(async ({ index, clock }) => {
        const now = clock.now();
        await index.upsert(entry("far", 4.5), now);
        await index.upsert(entry("near", 0.5), now);
        await index.upsert(entry("mid", 2), now);
        await index.upsert(entry("outside", 9), now);
        const hits = await index.nearby(MG_ROAD, 5, "MINI", 10);
        assert.deepEqual(
          hits.map((h) => h.driverId),
          ["near", "mid", "far"],
        );
        assert.ok(Math.abs((hits[0]?.distanceKm ?? 0) - 0.5) < 0.02);
      }));

    test("respects the limit and filters by vehicle type and availability", () =>
      withIndex(async ({ index, clock }) => {
        const now = clock.now();
        await index.upsert(entry("auto", 1, "AUTO"), now);
        await index.upsert(entry("busy", 1, "MINI", false), now);
        for (let i = 0; i < 5; i++)
          await index.upsert(entry(`m${i}`, 0.2 + i * 0.1), now);
        assert.equal((await index.nearby(MG_ROAD, 5, "MINI", 3)).length, 3);
        assert.ok(
          !(await index.nearby(MG_ROAD, 5, "MINI", 10)).some(
            (h) => h.driverId === "busy",
          ),
        );
        await index.setAvailable("busy", true);
        assert.ok(
          (await index.nearby(MG_ROAD, 5, "MINI", 10)).some((h) => h.driverId === "busy"),
        );
        await index.setAvailable("busy", false);
        assert.ok(
          !(await index.nearby(MG_ROAD, 5, "MINI", 10)).some(
            (h) => h.driverId === "busy",
          ),
        );
      }));

    test("agrees with brute force on 400 random drivers x 20 random queries", () =>
      withIndex(async ({ index, clock }) => {
        // Backends use slightly different Earth radii (Redis: 6372.8 km, ours: 6371.0 km, ~0.03%),
        // so a driver within ~0.1% of the radius may legitimately land on either side.
        // Everything clearly inside MUST be returned; everything clearly outside must NOT be.
        const RADIUS = 3;
        const BAND = RADIUS * 0.001;
        let seed = 42;
        const rnd = () =>
          (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
        const all: { id: string; p: { lat: number; lng: number } }[] = [];
        for (let i = 0; i < 400; i++) {
          const p = { lat: 12.9 + rnd() * 0.15, lng: 77.5 + rnd() * 0.15 };
          all.push({ id: `d${i}`, p });
          await index.upsert(
            { driverId: `d${i}`, location: p, vehicleType: "MINI", available: true },
            clock.now(),
          );
        }
        let checked = 0;
        for (let q = 0; q < 20; q++) {
          const origin = { lat: 12.9 + rnd() * 0.15, lng: 77.5 + rnd() * 0.15 };
          const got = new Set(
            (await index.nearby(origin, RADIUS, "MINI", 1000)).map((h) => h.driverId),
          );
          for (const d of all) {
            const km = haversineKm(origin, d.p);
            if (km < RADIUS - BAND)
              assert.ok(got.has(d.id), `${d.id} at ${km} km must be found`);
            if (km > RADIUS + BAND)
              assert.ok(!got.has(d.id), `${d.id} at ${km} km must not be found`);
            checked++;
          }
        }
        assert.equal(checked, 8000);
      }));

    test("moving a driver across cells updates results; removed drivers vanish", () =>
      withIndex(async ({ index, clock }) => {
        await index.upsert(entry("d", 0), clock.now());
        await index.upsert(entry("d", 30), clock.now());
        assert.equal((await index.nearby(MG_ROAD, 5, "MINI", 5)).length, 0);
        assert.equal((await index.nearby(north(MG_ROAD, 30), 1, "MINI", 5)).length, 1);
        await index.remove("d");
        assert.equal((await index.nearby(north(MG_ROAD, 30), 1, "MINI", 5)).length, 0);
        await index.remove("d"); // idempotent
      }));

    test("countAvailableNear counts available drivers of every vehicle type", () =>
      withIndex(async ({ index, clock }) => {
        await index.upsert(entry("a", 1, "MINI"), clock.now());
        await index.upsert(entry("b", 1, "AUTO"), clock.now());
        await index.upsert(entry("c", 1, "MINI", false), clock.now());
        await index.upsert(entry("d", 20, "MINI"), clock.now());
        assert.equal(await index.countAvailableNear(MG_ROAD, 3), 2);
      }));

    test("evictStale removes only AVAILABLE drivers that stopped pinging", () =>
      withIndex(async ({ index, clock }) => {
        await index.upsert(entry("quiet", 1), clock.now());
        await index.upsert(entry("chatty", 1), clock.now());
        await index.upsert(entry("busy-quiet", 1, "MINI", false), clock.now());
        clock.advance(10_000);
        await index.upsert(entry("chatty", 1), clock.now()); // fresh ping
        clock.advance(10_000);
        const gone = await index.evictStale(clock.now(), 15_000);
        assert.deepEqual(gone, ["quiet"]);
        assert.deepEqual(
          (await index.nearby(MG_ROAD, 5, "MINI", 10)).map((h) => h.driverId),
          ["chatty"],
        );
        // a busy driver's availability can still be restored after its entry survived
        await index.setAvailable("busy-quiet", true);
        assert.ok(
          (await index.nearby(MG_ROAD, 5, "MINI", 10)).some(
            (h) => h.driverId === "busy-quiet",
          ),
        );
      }));
  });
}
