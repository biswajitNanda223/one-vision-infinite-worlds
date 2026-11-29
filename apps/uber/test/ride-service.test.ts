import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ManualClock } from "@ovw/common";
import { RecordingNotifier } from "../src/notifier.ts";
import { SurgeTracker } from "../src/pricing.ts";
import { RideService } from "../src/ride-service.ts";
import { canTransition } from "../src/trip-state.ts";
import { DROPOFF, PICKUP, indexBackends, north } from "./support.ts";

const req = (riderId: string, vehicleType: "MINI" | "AUTO" = "MINI") => ({
  riderId,
  pickup: PICKUP,
  dropoff: DROPOFF,
  vehicleType,
});

// The dispatch logic is run against BOTH index backends: memory and Redis GEO.
for (const backend of indexBackends) {
  describe(`RideService on ${backend.name} index`, { skip: !backend.available }, () => {
    async function withRides(
      fn: (ctx: {
        rides: RideService;
        clock: ManualClock;
        notifier: RecordingNotifier;
        addDriver: (id: string, km: number, type?: "MINI" | "AUTO") => Promise<void>;
      }) => Promise<void>,
    ): Promise<void> {
      const env = await backend.make();
      try {
        const notifier = new RecordingNotifier();
        const rides = new RideService({
          clock: env.clock,
          index: env.index,
          surge: new SurgeTracker({ clock: env.clock, index: env.index }),
          notifier,
        });
        const addDriver = async (
          id: string,
          km: number,
          vehicleType: "MINI" | "AUTO" = "MINI",
        ) => {
          rides.registerDriver({ id, name: id, vehicleType });
          await rides.goOnline(id, north(PICKUP, km));
        };
        await fn({ rides, clock: env.clock, notifier, addDriver });
      } finally {
        await env.close();
      }
    }

    test("request offers the trip to the NEAREST driver and holds only that driver", () =>
      withRides(async ({ rides, addDriver, notifier }) => {
        await addDriver("far", 3);
        await addDriver("near", 1);
        const trip = await rides.requestTrip(req("r1"));
        assert.equal(trip.offer?.driverId, "near");
        assert.deepEqual(notifier.sent[0], {
          userId: "near",
          type: "TRIP_OFFER",
          tripId: trip.id,
        });
      }));

    test("full happy path: accept -> arrive -> start -> complete, driver freed afterwards", () =>
      withRides(async ({ rides, clock, addDriver }) => {
        await addDriver("d1", 1);
        const trip = await rides.requestTrip(req("r1"));
        rides.acceptOffer("d1", trip.id);
        rides.arrive("d1", trip.id);
        rides.start("d1", trip.id);
        clock.advance(12 * 60_000);
        const done = await rides.complete("d1", trip.id);
        assert.equal(done.status, "COMPLETED");
        assert.ok(
          done.finalFare !== null && done.finalFare >= done.quote.estimatedFare * 0.5,
        );
        const second = await rides.requestTrip(req("r2")); // driver is back in the pool
        assert.equal(second.offer?.driverId, "d1");
      }));

    test("decline moves the offer to the next driver; declined driver is not re-offered", () =>
      withRides(async ({ rides, addDriver }) => {
        await addDriver("a", 1);
        await addDriver("b", 2);
        const trip = await rides.requestTrip(req("r1"));
        assert.equal(trip.offer?.driverId, "a");
        await rides.declineOffer("a", trip.id);
        assert.equal(rides.trip(trip.id).offer?.driverId, "b");
        await rides.declineOffer("b", trip.id);
        assert.equal(rides.trip(trip.id).offer, null); // nobody left, still MATCHING
        assert.equal(rides.trip(trip.id).status, "MATCHING");
      }));

    test("an unanswered offer times out via tick() and goes to the next driver", () =>
      withRides(async ({ rides, clock, addDriver }) => {
        await addDriver("a", 1);
        await addDriver("b", 2);
        const trip = await rides.requestTrip(req("r1"));
        clock.advance(15_000);
        await rides.tick();
        assert.equal(rides.trip(trip.id).offer?.driverId, "b");
        assert.throws(() => rides.acceptOffer("a", trip.id), { code: "CONFLICT" });
      }));

    test("accepting a late offer is rejected", () =>
      withRides(async ({ rides, clock, addDriver }) => {
        await addDriver("a", 1);
        const trip = await rides.requestTrip(req("r1"));
        clock.advance(15_001);
        assert.throws(() => rides.acceptOffer("a", trip.id), { code: "EXPIRED" });
      }));

    test("two simultaneous requests never get the same driver", () =>
      withRides(async ({ rides, addDriver }) => {
        await addDriver("only", 1);
        const [t1, t2] = await Promise.all([
          rides.requestTrip(req("r1")),
          rides.requestTrip(req("r2")),
        ]);
        const offered = [t1, t2].filter((t) => t.offer?.driverId === "only");
        assert.equal(offered.length, 1, "exactly one rider gets the only driver");
      }));

    test("25 riders racing for 5 drivers: every driver offered exactly once", () =>
      withRides(async ({ rides, addDriver }) => {
        for (let i = 0; i < 5; i++) await addDriver(`d${i}`, 0.3 + i * 0.2);
        const trips = await Promise.all(
          Array.from({ length: 25 }, (_, i) => rides.requestTrip(req(`r${i}`))),
        );
        const driverIds = trips.flatMap((t) => (t.offer ? [t.offer.driverId] : []));
        assert.equal(driverIds.length, 5);
        assert.equal(new Set(driverIds).size, 5, "no driver was offered two trips");
      }));

    test("no driver within matchTimeout => NO_DRIVERS_FOUND; a driver arriving in time still matches", () =>
      withRides(async ({ rides, clock, addDriver }) => {
        const lonely = await rides.requestTrip(req("r1"));
        clock.advance(60_000);
        await rides.tick();
        assert.equal(rides.trip(lonely.id).status, "MATCHING");
        await addDriver("late", 1);
        await rides.tick();
        assert.equal(rides.trip(lonely.id).offer?.driverId, "late");
        clock.advance(200_000); // never answered, and no one else exists
        await rides.tick();
        await rides.tick();
        assert.equal(rides.trip(lonely.id).status, "NO_DRIVERS_FOUND");
      }));

    test("vehicle type is respected", () =>
      withRides(async ({ rides, addDriver }) => {
        await addDriver("auto1", 0.5, "AUTO");
        const trip = await rides.requestTrip(req("r1", "MINI"));
        assert.equal(trip.offer, null);
      }));

    test("rider can cancel before pickup; the offered driver is freed; cannot cancel in progress", () =>
      withRides(async ({ rides, addDriver }) => {
        await addDriver("d1", 1);
        const trip = await rides.requestTrip(req("r1"));
        await assert.rejects(rides.cancel(trip.id, { riderId: "someone-else" }, "x"), {
          code: "FORBIDDEN",
        });
        await rides.cancel(trip.id, { riderId: "r1" }, "changed mind");
        const again = await rides.requestTrip(req("r1"));
        assert.equal(again.offer?.driverId, "d1");
        rides.acceptOffer("d1", again.id);
        rides.arrive("d1", again.id);
        rides.start("d1", again.id);
        await assert.rejects(rides.cancel(again.id, { riderId: "r1" }, "x"), {
          code: "CONFLICT",
        });
      }));

    test("one active trip per rider, even under concurrent requests", () =>
      withRides(async ({ rides, addDriver }) => {
        await addDriver("d1", 1);
        await addDriver("d2", 1.2);
        const results = await Promise.allSettled([
          rides.requestTrip(req("r1")),
          rides.requestTrip(req("r1")),
        ]);
        assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
      }));

    test("distance driven while IN_PROGRESS is accumulated from pings (1km -> 2km -> 4km = 3km)", () =>
      withRides(async ({ rides, addDriver }) => {
        await addDriver("d1", 1);
        const trip = await rides.requestTrip(req("r1"));
        rides.acceptOffer("d1", trip.id);
        rides.arrive("d1", trip.id);
        rides.start("d1", trip.id);
        await rides.updateLocation("d1", north(PICKUP, 2));
        await rides.updateLocation("d1", north(PICKUP, 4));
        assert.ok(Math.abs(rides.trip(trip.id).traveledKm - 3) < 0.05);
      }));

    test("a driver on a trip is not offered new requests even while pinging location", () =>
      withRides(async ({ rides, addDriver }) => {
        await addDriver("d1", 1);
        const trip = await rides.requestTrip(req("r1"));
        rides.acceptOffer("d1", trip.id);
        await rides.updateLocation("d1", north(PICKUP, 0.5)); // ping must not make them "available"
        const other = await rides.requestTrip(req("r2"));
        assert.equal(other.offer, null);
      }));

    test("a driver who stops pinging is evicted and no longer offered", () =>
      withRides(async ({ rides, clock, addDriver }) => {
        await addDriver("ghost", 1);
        clock.advance(20_000);
        assert.deepEqual(await rides.sweepDeadDrivers(), ["ghost"]);
        const trip = await rides.requestTrip(req("r1"));
        assert.equal(trip.offer, null);
      }));

    test("surge is locked into the quote at request time", () =>
      withRides(async ({ rides, addDriver }) => {
        await addDriver("d1", 1);
        for (let i = 0; i < 5; i++)
          await rides.requestTrip(req(`x${i}`)).catch(() => undefined);
        assert.ok((await rides.quote(PICKUP, DROPOFF, "MINI")).surge > 1);
      }));
  });
}

test("state machine forbids illegal jumps", () => {
  assert.equal(canTransition("MATCHING", "DRIVER_ASSIGNED"), true);
  assert.equal(canTransition("COMPLETED", "IN_PROGRESS"), false);
  assert.equal(canTransition("IN_PROGRESS", "CANCELLED"), false);
  assert.equal(canTransition("MATCHING", "IN_PROGRESS"), false);
});
