import { AppError, newId } from "@ovw/common";
import type { Clock } from "@ovw/common";
import { haversineKm } from "@ovw/geo";
import type { LatLng } from "@ovw/geo";
import type { DriverLocationIndex } from "./location-index.ts";
import type { Notifier } from "./notifier.ts";
import { RATE_CARDS, computeFare, estimateDurationMin } from "./pricing.ts";
import type { SurgeTracker } from "./pricing.ts";
import { ACTIVE_STATUSES, assertTransition } from "./trip-state.ts";
import type { Driver, Quote, Trip, TripStatus, VehicleType } from "./types.ts";

export interface RideConfig {
  searchRadiusKm: number;
  offerTtlMs: number; // how long one driver has to accept
  matchTimeoutMs: number; // give up on the whole request after this
  candidatesPerSearch: number;
}

export const DEFAULT_RIDE_CONFIG: RideConfig = {
  searchRadiusKm: 5,
  offerTtlMs: 15_000,
  matchTimeoutMs: 120_000,
  candidatesPerSearch: 10,
};

interface Deps {
  clock: Clock;
  index: DriverLocationIndex;
  surge: SurgeTracker;
  notifier: Notifier;
  config?: RideConfig;
}

/**
 * Owns drivers and trips. Single-writer-per-entity is the key invariant:
 *  - a driver is in exactly one of OFFLINE / AVAILABLE / OFFERED / ON_TRIP
 *  - a driver holds at most ONE outstanding offer, so no driver is double-booked
 *  - a trip has at most one live offer
 * In production each of those is a conditional write (Redis Lua / DB row version).
 */
export class RideService {
  private readonly d: Required<Deps>;
  private readonly drivers = new Map<string, Driver>();
  private readonly trips = new Map<string, Trip>();

  constructor(deps: Deps) {
    this.d = { config: DEFAULT_RIDE_CONFIG, ...deps };
  }

  // ---------- drivers ----------

  registerDriver(input: { id: string; name: string; vehicleType: VehicleType }): Driver {
    const driver: Driver = { ...input, status: "OFFLINE", location: null };
    this.drivers.set(driver.id, driver);
    return driver;
  }

  private driver(id: string): Driver {
    const d = this.drivers.get(id);
    if (!d) throw new AppError("NOT_FOUND", `driver ${id} not found`);
    return d;
  }

  goOnline(driverId: string, location: LatLng): Driver {
    const d = this.driver(driverId);
    if (d.status !== "OFFLINE") throw new AppError("CONFLICT", `driver is ${d.status}`);
    d.status = "AVAILABLE";
    d.location = location;
    this.d.index.upsert({
      driverId,
      location,
      vehicleType: d.vehicleType,
      available: true,
    });
    return d;
  }

  goOffline(driverId: string): Driver {
    const d = this.driver(driverId);
    if (d.status === "OFFERED" || d.status === "ON_TRIP") {
      throw new AppError("CONFLICT", "finish or decline the current trip first");
    }
    d.status = "OFFLINE";
    this.d.index.remove(driverId);
    return d;
  }

  /** Called every ~4s per online driver: the highest-QPS write path in the system. */
  updateLocation(driverId: string, location: LatLng): void {
    const d = this.driver(driverId);
    if (d.status === "OFFLINE") throw new AppError("CONFLICT", "driver is offline");
    const prev = d.location;
    d.location = location;
    this.d.index.upsert({
      driverId,
      location,
      vehicleType: d.vehicleType,
      available: d.status === "AVAILABLE",
    });
    // While driving the rider, accumulate real distance for the final fare.
    const trip = this.activeTripOfDriver(driverId);
    if (trip?.status === "IN_PROGRESS" && prev)
      trip.traveledKm += haversineKm(prev, location);
  }

  private activeTripOfDriver(driverId: string): Trip | undefined {
    for (const t of this.trips.values())
      if (t.driverId === driverId && ACTIVE_STATUSES.includes(t.status)) return t;
    return undefined;
  }

  // ---------- quoting & requesting ----------

  quote(pickup: LatLng, dropoff: LatLng, vehicleType: VehicleType): Quote {
    const distanceKm = haversineKm(pickup, dropoff) * 1.3; // road factor over straight line
    if (distanceKm < 0.1)
      throw new AppError("INVALID", "pickup and dropoff are too close");
    const durationMin = estimateDurationMin(distanceKm);
    const surge = this.d.surge.multiplier(pickup);
    const estimatedFare = computeFare(
      RATE_CARDS[vehicleType],
      distanceKm,
      durationMin,
      surge,
    );
    return { distanceKm, durationMin, surge, estimatedFare };
  }

  requestTrip(input: {
    riderId: string;
    pickup: LatLng;
    dropoff: LatLng;
    vehicleType: VehicleType;
  }): Trip {
    for (const t of this.trips.values()) {
      if (t.riderId === input.riderId && ACTIVE_STATUSES.includes(t.status)) {
        throw new AppError("CONFLICT", "rider already has an active trip");
      }
    }
    const quote = this.quote(input.pickup, input.dropoff, input.vehicleType);
    this.d.surge.recordRequest(input.pickup); // demand signal (after quoting, so we don't surge ourselves)
    const trip: Trip = {
      id: newId("trp"),
      ...input,
      status: "MATCHING",
      driverId: null,
      quote,
      offer: null,
      declinedBy: [],
      createdAt: this.d.clock.now(),
      startedAt: null,
      completedAt: null,
      traveledKm: 0,
      finalFare: null,
      cancelReason: null,
    };
    this.trips.set(trip.id, trip);
    this.offerNext(trip);
    return trip;
  }

  // ---------- dispatch ----------

  /** Offer the trip to the nearest eligible driver. Returns false if nobody is available right now. */
  private offerNext(trip: Trip): boolean {
    const { index, config, clock, notifier } = this.d;
    const candidates = index.nearby(
      trip.pickup,
      config.searchRadiusKm,
      trip.vehicleType,
      config.candidatesPerSearch,
    );
    for (const c of candidates) {
      const driver = this.driver(c.driverId);
      if (driver.status !== "AVAILABLE" || trip.declinedBy.includes(c.driverId)) continue;
      driver.status = "OFFERED"; // claim: nobody else can be offered this driver now
      index.setAvailable(driver.id, false);
      trip.offer = { driverId: driver.id, expiresAt: clock.now() + config.offerTtlMs };
      notifier.notify(driver.id, { type: "TRIP_OFFER", tripId: trip.id });
      return true;
    }
    return false;
  }

  private releaseDriver(driverId: string): void {
    const d = this.driver(driverId);
    if (d.status === "OFFERED" || d.status === "ON_TRIP") {
      d.status = "AVAILABLE";
      this.d.index.setAvailable(driverId, true);
    }
  }

  acceptOffer(driverId: string, tripId: string): Trip {
    const trip = this.trip(tripId);
    const offer = trip.offer;
    if (trip.status !== "MATCHING" || !offer || offer.driverId !== driverId) {
      throw new AppError("CONFLICT", "no live offer for this driver");
    }
    if (offer.expiresAt <= this.d.clock.now())
      throw new AppError("EXPIRED", "offer expired");
    assertTransition(trip.status, "DRIVER_ASSIGNED");
    trip.status = "DRIVER_ASSIGNED";
    trip.driverId = driverId;
    trip.offer = null;
    this.driver(driverId).status = "ON_TRIP";
    this.d.notifier.notify(trip.riderId, { type: "DRIVER_ASSIGNED", tripId });
    return trip;
  }

  declineOffer(driverId: string, tripId: string): Trip {
    const trip = this.trip(tripId);
    if (trip.status !== "MATCHING" || trip.offer?.driverId !== driverId) {
      throw new AppError("CONFLICT", "no live offer for this driver");
    }
    this.expireOffer(trip);
    this.offerNext(trip);
    return trip;
  }

  private expireOffer(trip: Trip): void {
    if (!trip.offer) return;
    trip.declinedBy.push(trip.offer.driverId);
    this.releaseDriver(trip.offer.driverId);
    trip.offer = null;
  }

  /** Timer-driven (every ~1s in prod): moves stalled MATCHING trips forward. */
  tick(): void {
    const now = this.d.clock.now();
    for (const trip of this.trips.values()) {
      if (trip.status !== "MATCHING") continue;
      if (trip.offer && trip.offer.expiresAt <= now) this.expireOffer(trip);
      if (
        !trip.offer &&
        !this.offerNext(trip) &&
        now - trip.createdAt >= this.d.config.matchTimeoutMs
      ) {
        this.transition(trip, "NO_DRIVERS_FOUND");
        this.d.notifier.notify(trip.riderId, {
          type: "NO_DRIVERS_FOUND",
          tripId: trip.id,
        });
      }
    }
  }

  // ---------- trip lifecycle ----------

  private transition(trip: Trip, to: TripStatus): void {
    assertTransition(trip.status, to);
    trip.status = to;
  }

  private assertDriver(trip: Trip, driverId: string): void {
    if (trip.driverId !== driverId)
      throw new AppError("FORBIDDEN", "not the assigned driver");
  }

  arrive(driverId: string, tripId: string): Trip {
    const trip = this.trip(tripId);
    this.assertDriver(trip, driverId);
    this.transition(trip, "ARRIVED");
    this.d.notifier.notify(trip.riderId, { type: "DRIVER_ARRIVED", tripId });
    return trip;
  }

  start(driverId: string, tripId: string): Trip {
    const trip = this.trip(tripId);
    this.assertDriver(trip, driverId);
    this.transition(trip, "IN_PROGRESS");
    trip.startedAt = this.d.clock.now();
    return trip;
  }

  complete(driverId: string, tripId: string): Trip {
    const trip = this.trip(tripId);
    this.assertDriver(trip, driverId);
    this.transition(trip, "COMPLETED");
    trip.completedAt = this.d.clock.now();
    const actualMin = (trip.completedAt - (trip.startedAt ?? trip.completedAt)) / 60_000;
    // Never charge less than the distance the rider agreed to, never more than 1.5x the upfront price.
    const km = Math.max(trip.traveledKm, trip.quote.distanceKm);
    const raw = computeFare(
      RATE_CARDS[trip.vehicleType],
      km,
      Math.max(actualMin, trip.quote.durationMin),
      trip.quote.surge,
    );
    trip.finalFare = Math.min(raw, Math.round(trip.quote.estimatedFare * 1.5));
    this.releaseDriver(driverId);
    this.d.notifier.notify(trip.riderId, { type: "TRIP_COMPLETED", tripId });
    return trip;
  }

  cancel(
    tripId: string,
    by: { riderId: string } | { driverId: string },
    reason: string,
  ): Trip {
    const trip = this.trip(tripId);
    if ("riderId" in by && trip.riderId !== by.riderId)
      throw new AppError("FORBIDDEN", "not your trip");
    if ("driverId" in by) this.assertDriver(trip, by.driverId);
    this.transition(trip, "CANCELLED");
    trip.cancelReason = reason;
    if (trip.offer) this.expireOffer(trip);
    if (trip.driverId) this.releaseDriver(trip.driverId);
    return trip;
  }

  trip(id: string): Trip {
    const t = this.trips.get(id);
    if (!t) throw new AppError("NOT_FOUND", `trip ${id} not found`);
    return t;
  }

  /** Rider-facing view: the trip plus the live driver location, if assigned. */
  view(tripId: string): { trip: Trip; driverLocation: LatLng | null } {
    const trip = this.trip(tripId);
    return {
      trip,
      driverLocation: trip.driverId ? this.driver(trip.driverId).location : null,
    };
  }
}
