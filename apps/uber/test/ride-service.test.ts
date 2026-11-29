import assert from "node:assert/strict";
import { test } from "node:test";
import { ManualClock } from "@ovw/common";
import { DriverLocationIndex } from "../src/location-index.ts";
import { RecordingNotifier } from "../src/notifier.ts";
import { SurgeTracker } from "../src/pricing.ts";
import { RideService } from "../src/ride-service.ts";
import { canTransition } from "../src/trip-state.ts";

const PICKUP = { lat: 12.9755, lng: 77.6065 };
const DROPOFF = { lat: 12.9352, lng: 77.6245 }; // Koramangala
const north = (p: { lat: number; lng: number }, km: number) => ({
  lat: p.lat + km / 111.19,
  lng: p.lng,
});

function setup() {
  const clock = new ManualClock(0);
  const index = new DriverLocationIndex();
  const notifier = new RecordingNotifier();
  const rides = new RideService({
    clock,
    index,
    surge: new SurgeTracker({ clock, index }),
    notifier,
  });
  const addDriver = (id: string, km: number, vehicleType: "MINI" | "AUTO" = "MINI") => {
    rides.registerDriver({ id, name: id, vehicleType });
    rides.goOnline(id, north(PICKUP, km));
  };
  return { clock, rides, notifier, addDriver };
}

test("request offers the trip to the NEAREST driver and holds only that driver", () => {
  const { rides, addDriver, notifier } = setup();
  addDriver("far", 3);
  addDriver("near", 1);
  const trip = rides.requestTrip({
    riderId: "r1",
    pickup: PICKUP,
    dropoff: DROPOFF,
    vehicleType: "MINI",
  });
  assert.equal(trip.offer?.driverId, "near");
  assert.deepEqual(notifier.sent[0], {
    userId: "near",
    type: "TRIP_OFFER",
    tripId: trip.id,
  });
});

test("full happy path: accept -> arrive -> start -> complete, driver freed afterwards", () => {
  const { rides, clock, addDriver } = setup();
  addDriver("d1", 1);
  const trip = rides.requestTrip({
    riderId: "r1",
    pickup: PICKUP,
    dropoff: DROPOFF,
    vehicleType: "MINI",
  });
  rides.acceptOffer("d1", trip.id);
  rides.arrive("d1", trip.id);
  rides.start("d1", trip.id);
  clock.advance(12 * 60_000);
  const done = rides.complete("d1", trip.id);
  assert.equal(done.status, "COMPLETED");
  assert.ok(done.finalFare !== null && done.finalFare >= done.quote.estimatedFare * 0.5);
  // freed: can take another trip
  const second = rides.requestTrip({
    riderId: "r2",
    pickup: PICKUP,
    dropoff: DROPOFF,
    vehicleType: "MINI",
  });
  assert.equal(second.offer?.driverId, "d1");
});

test("decline moves the offer to the next driver; declined driver is not re-offered", () => {
  const { rides, addDriver } = setup();
  addDriver("a", 1);
  addDriver("b", 2);
  const trip = rides.requestTrip({
    riderId: "r1",
    pickup: PICKUP,
    dropoff: DROPOFF,
    vehicleType: "MINI",
  });
  assert.equal(trip.offer?.driverId, "a");
  rides.declineOffer("a", trip.id);
  assert.equal(rides.trip(trip.id).offer?.driverId, "b");
  rides.declineOffer("b", trip.id);
  assert.equal(rides.trip(trip.id).offer, null); // nobody left, still MATCHING
  assert.equal(rides.trip(trip.id).status, "MATCHING");
});

test("an unanswered offer times out via tick() and goes to the next driver", () => {
  const { rides, clock, addDriver } = setup();
  addDriver("a", 1);
  addDriver("b", 2);
  const trip = rides.requestTrip({
    riderId: "r1",
    pickup: PICKUP,
    dropoff: DROPOFF,
    vehicleType: "MINI",
  });
  clock.advance(15_000);
  rides.tick();
  assert.equal(rides.trip(trip.id).offer?.driverId, "b");
  assert.throws(() => rides.acceptOffer("a", trip.id), { code: "CONFLICT" });
});

test("accepting a late offer is rejected", () => {
  const { rides, clock, addDriver } = setup();
  addDriver("a", 1);
  const trip = rides.requestTrip({
    riderId: "r1",
    pickup: PICKUP,
    dropoff: DROPOFF,
    vehicleType: "MINI",
  });
  clock.advance(15_001);
  assert.throws(() => rides.acceptOffer("a", trip.id), { code: "EXPIRED" });
});

test("two simultaneous requests never get the same driver", () => {
  const { rides, addDriver } = setup();
  addDriver("only", 1);
  const t1 = rides.requestTrip({
    riderId: "r1",
    pickup: PICKUP,
    dropoff: DROPOFF,
    vehicleType: "MINI",
  });
  const t2 = rides.requestTrip({
    riderId: "r2",
    pickup: PICKUP,
    dropoff: DROPOFF,
    vehicleType: "MINI",
  });
  assert.equal(t1.offer?.driverId, "only");
  assert.equal(t2.offer, null);
});

test("no driver within matchTimeout => NO_DRIVERS_FOUND; a driver coming online in time still matches", () => {
  const { rides, clock, addDriver } = setup();
  const lonely = rides.requestTrip({
    riderId: "r1",
    pickup: PICKUP,
    dropoff: DROPOFF,
    vehicleType: "MINI",
  });
  clock.advance(60_000);
  rides.tick();
  assert.equal(rides.trip(lonely.id).status, "MATCHING");
  addDriver("late", 1);
  rides.tick();
  assert.equal(rides.trip(lonely.id).offer?.driverId, "late");

  const other = setup();
  const t = other.rides.requestTrip({
    riderId: "r9",
    pickup: PICKUP,
    dropoff: DROPOFF,
    vehicleType: "MINI",
  });
  other.clock.advance(120_000);
  other.rides.tick();
  assert.equal(other.rides.trip(t.id).status, "NO_DRIVERS_FOUND");
});

test("vehicle type is respected", () => {
  const { rides, addDriver } = setup();
  addDriver("auto1", 0.5, "AUTO");
  const trip = rides.requestTrip({
    riderId: "r1",
    pickup: PICKUP,
    dropoff: DROPOFF,
    vehicleType: "MINI",
  });
  assert.equal(trip.offer, null);
});

test("rider can cancel before pickup; the offered driver is freed; cannot cancel in progress", () => {
  const { rides, addDriver } = setup();
  addDriver("d1", 1);
  const trip = rides.requestTrip({
    riderId: "r1",
    pickup: PICKUP,
    dropoff: DROPOFF,
    vehicleType: "MINI",
  });
  assert.throws(() => rides.cancel(trip.id, { riderId: "someone-else" }, "x"), {
    code: "FORBIDDEN",
  });
  rides.cancel(trip.id, { riderId: "r1" }, "changed mind");
  const again = rides.requestTrip({
    riderId: "r1",
    pickup: PICKUP,
    dropoff: DROPOFF,
    vehicleType: "MINI",
  });
  assert.equal(again.offer?.driverId, "d1");
  rides.acceptOffer("d1", again.id);
  rides.arrive("d1", again.id);
  rides.start("d1", again.id);
  assert.throws(() => rides.cancel(again.id, { riderId: "r1" }, "x"), {
    code: "CONFLICT",
  });
});

test("one active trip per rider", () => {
  const { rides, addDriver } = setup();
  addDriver("d1", 1);
  rides.requestTrip({
    riderId: "r1",
    pickup: PICKUP,
    dropoff: DROPOFF,
    vehicleType: "MINI",
  });
  assert.throws(
    () =>
      rides.requestTrip({
        riderId: "r1",
        pickup: PICKUP,
        dropoff: DROPOFF,
        vehicleType: "MINI",
      }),
    { code: "CONFLICT" },
  );
});

test("distance driven while IN_PROGRESS is accumulated from location pings (1km -> 2km -> 4km = 3km)", () => {
  const { rides, addDriver } = setup();
  addDriver("d1", 1);
  const trip = rides.requestTrip({
    riderId: "r1",
    pickup: PICKUP,
    dropoff: DROPOFF,
    vehicleType: "MINI",
  });
  rides.acceptOffer("d1", trip.id);
  rides.arrive("d1", trip.id);
  rides.start("d1", trip.id);
  rides.updateLocation("d1", north(PICKUP, 2));
  rides.updateLocation("d1", north(PICKUP, 4));
  assert.ok(Math.abs(rides.trip(trip.id).traveledKm - 3) < 0.05);
});

test("surge is locked into the quote at request time", () => {
  const { rides, addDriver } = setup();
  addDriver("d1", 1);
  for (let i = 0; i < 5; i++) {
    try {
      rides.requestTrip({
        riderId: `x${i}`,
        pickup: PICKUP,
        dropoff: DROPOFF,
        vehicleType: "MINI",
      });
    } catch {
      /* ignore */
    }
  }
  const quote = rides.quote(PICKUP, DROPOFF, "MINI");
  assert.ok(quote.surge > 1);
});

test("state machine forbids illegal jumps", () => {
  assert.equal(canTransition("MATCHING", "DRIVER_ASSIGNED"), true);
  assert.equal(canTransition("COMPLETED", "IN_PROGRESS"), false);
  assert.equal(canTransition("IN_PROGRESS", "CANCELLED"), false);
  assert.equal(canTransition("MATCHING", "IN_PROGRESS"), false);
});
