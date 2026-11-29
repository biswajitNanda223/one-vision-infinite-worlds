import { AppError, newId } from "@ovw/common";
import type { Clock } from "@ovw/common";
import { haversineKm } from "@ovw/geo";
import type { LatLng } from "@ovw/geo";
import type { DriverIndex } from "./location-index.ts";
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
  /** An AVAILABLE driver silent for this long is considered gone (app killed, no signal). */
  driverStaleMs: number;
}

export const DEFAULT_RIDE_CONFIG: RideConfig = {
  searchRadiusKm: 5,
  offerTtlMs: 15_000,
  matchTimeoutMs: 120_000,
  candidatesPerSearch: 10,
  driverStaleMs: 15_000,
};

interface Deps {
  clock: Clock;
  index: DriverIndex;
  surge: SurgeTracker;
  notifier: Notifier;
  config?: RideConfig;
}

/**
 * Owns drivers and trips. Single-writer-per-entity is the key invariant:
 *  - a driver is in exactly one of OFFLINE / AVAILABLE / OFFERED / ON_TRIP
 *  - a driver holds at most ONE outstanding offer, so no driver is double-booked
 *  - a trip has at most one live offer
 *
 * CONCURRENCY RULE for this class: the index is async (network I/O), so every
 * check-then-claim on a driver or trip is done SYNCHRONOUSLY on the in-process state and
 * only afterwards is the index told. No `await` sits between "is this driver AVAILABLE?" and
 * "mark them OFFERED". In a multi-instance deployment that same claim becomes a conditional
 * write in the shared store (Redis `SET NX` / SQL `WHERE status='AVAILABLE'`); drivers and trips
 * here are single-instance in-memory state (see docs/system-design/uber/04).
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

  async goOnline(driverId: string, location: LatLng): Promise<Driver> {
    const d = this.driver(driverId);
    if (d.status !== "OFFLINE") throw new AppError("CONFLICT", `driver is ${d.status}`);
    d.status = "AVAILABLE";
    d.location = location;
    await this.d.index.upsert(
      { driverId, location, vehicleType: d.vehicleType, available: true },
      this.d.clock.now(),
    );
    return d;
  }

  async goOffline(driverId: string): Promise<Driver> {
    const d = this.driver(driverId);
    if (d.status === "OFFERED" || d.status === "ON_TRIP") {
      throw new AppError("CONFLICT", "finish or decline the current trip first");
    }
    d.status = "OFFLINE";
    await this.d.index.remove(driverId);
    return d;
  }

  /** Called every ~4s per online driver: the highest-QPS write path in the system. */
  async updateLocation(driverId: string, location: LatLng): Promise<void> {
    const d = this.driver(driverId);
    if (d.status === "OFFLINE") throw new AppError("CONFLICT", "driver is offline");
    const prev = d.location;
    d.location = location;
    // While driving the rider, accumulate real distance for the final fare.
    const trip = this.activeTripOfDriver(driverId);
    if (trip?.status === "IN_PROGRESS" && prev)
      trip.traveledKm += haversineKm(prev, location);
    await this.d.index.upsert(
      {
        driverId,
        location,
        vehicleType: d.vehicleType,
        available: d.status === "AVAILABLE",
      },
      this.d.clock.now(),
    );
  }

  /**
   * Janitor (every few seconds): AVAILABLE drivers that stopped pinging are taken offline so
   * riders are never offered a ghost. Returns the driver ids it removed.
   */
  async sweepDeadDrivers(): Promise<string[]> {
    const gone = await this.d.index.evictStale(
      this.d.clock.now(),
      this.d.config.driverStaleMs,
    );
    for (const id of gone) {
      const d = this.drivers.get(id);
      if (d?.status === "AVAILABLE") d.status = "OFFLINE";
    }
    return gone;
  }

  private activeTripOfDriver(driverId: string): Trip | undefined {
    for (const t of this.trips.values())
      if (t.driverId === driverId && ACTIVE_STATUSES.includes(t.status)) return t;
    return undefined;
  }

  // ---------- quoting & requesting ----------

  async quote(pickup: LatLng, dropoff: LatLng, vehicleType: VehicleType): Promise<Quote> {
    const distanceKm = haversineKm(pickup, dropoff) * 1.3; // road factor over straight line
    if (distanceKm < 0.1)
      throw new AppError("INVALID", "pickup and dropoff are too close");
    const durationMin = estimateDurationMin(distanceKm);
    const surge = await this.d.surge.multiplier(pickup);
    const estimatedFare = computeFare(
      RATE_CARDS[vehicleType],
      distanceKm,
      durationMin,
      surge,
    );
    return { distanceKm, durationMin, surge, estimatedFare };
  }

  async requestTrip(input: {
    riderId: string;
    pickup: LatLng;
    dropoff: LatLng;
    vehicleType: VehicleType;
  }): Promise<Trip> {
    // "one active trip per rider": checked and the trip registered with no await in between.
    for (const t of this.trips.values()) {
      if (t.riderId === input.riderId && ACTIVE_STATUSES.includes(t.status)) {
        throw new AppError("CONFLICT", "rider already has an active trip");
      }
    }
    const quote = await this.quote(input.pickup, input.dropoff, input.vehicleType);
    for (const t of this.trips.values()) {
      if (t.riderId === input.riderId && ACTIVE_STATUSES.includes(t.status)) {
        throw new AppError("CONFLICT", "rider already has an active trip");
      }
    }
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
    await this.offerNext(trip);
    return trip;
  }

  // ---------- dispatch ----------

  /** Offer the trip to the nearest eligible driver. Returns false if nobody is available right now. */
  private async offerNext(trip: Trip): Promise<boolean> {
    const { index, config, clock, notifier } = this.d;
    const candidates = await index.nearby(
      trip.pickup,
      config.searchRadiusKm,
      trip.vehicleType,
      config.candidatesPerSearch,
    );
    for (const c of candidates) {
      // The trip may have been cancelled or matched while we awaited the index.
      if (trip.status !== "MATCHING" || trip.offer) return false;
      const driver = this.drivers.get(c.driverId);
      if (
        !driver ||
        driver.status !== "AVAILABLE" ||
        trip.declinedBy.includes(c.driverId)
      )
        continue;
      // CLAIM (synchronous): after this line no other request can pick this driver.
      driver.status = "OFFERED";
      trip.offer = { driverId: driver.id, expiresAt: clock.now() + config.offerTtlMs };
      notifier.notify(driver.id, { type: "TRIP_OFFER", tripId: trip.id });
      await index.setAvailable(driver.id, false);
      return true;
    }
    return false;
  }

  /** Flip state synchronously, then tell the index. */
  private async releaseDriver(driverId: string): Promise<void> {
    const d = this.driver(driverId);
    if (d.status === "OFFERED" || d.status === "ON_TRIP") {
      d.status = "AVAILABLE";
      await this.d.index.setAvailable(driverId, true);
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

  async declineOffer(driverId: string, tripId: string): Promise<Trip> {
    const trip = this.trip(tripId);
    if (trip.status !== "MATCHING" || trip.offer?.driverId !== driverId) {
      throw new AppError("CONFLICT", "no live offer for this driver");
    }
    await this.expireOffer(trip);
    await this.offerNext(trip);
    return trip;
  }

  private async expireOffer(trip: Trip): Promise<void> {
    if (!trip.offer) return;
    const driverId = trip.offer.driverId;
    trip.declinedBy.push(driverId);
    trip.offer = null;
    await this.releaseDriver(driverId);
  }

  /** Timer-driven (every ~1s in prod): moves stalled MATCHING trips forward. */
  async tick(): Promise<void> {
    const now = this.d.clock.now();
    // Snapshot: trips created while we await below are handled by the next tick.
    for (const trip of Array.from(this.trips.values())) {
      if (trip.status !== "MATCHING") continue;
      if (trip.offer && trip.offer.expiresAt <= now) await this.expireOffer(trip);
      if (trip.status !== "MATCHING" || trip.offer) continue;
      const offered = await this.offerNext(trip);
      if (
        !offered &&
        trip.status === "MATCHING" &&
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

  async complete(driverId: string, tripId: string): Promise<Trip> {
    const trip = this.trip(tripId);
    this.assertDriver(trip, driverId);
    this.transition(trip, "COMPLETED");
    trip.completedAt = this.d.clock.now();
    const actualMin = (trip.completedAt - (trip.startedAt ?? trip.completedAt)) / 60_000;
    // Never charge less distance than the rider agreed to, never more than 1.5x the upfront price.
    const km = Math.max(trip.traveledKm, trip.quote.distanceKm);
    const raw = computeFare(
      RATE_CARDS[trip.vehicleType],
      km,
      Math.max(actualMin, trip.quote.durationMin),
      trip.quote.surge,
    );
    trip.finalFare = Math.min(raw, Math.round(trip.quote.estimatedFare * 1.5));
    this.d.notifier.notify(trip.riderId, { type: "TRIP_COMPLETED", tripId });
    await this.releaseDriver(driverId);
    return trip;
  }

  async cancel(
    tripId: string,
    by: { riderId: string } | { driverId: string },
    reason: string,
  ): Promise<Trip> {
    const trip = this.trip(tripId);
    if ("riderId" in by && trip.riderId !== by.riderId)
      throw new AppError("FORBIDDEN", "not your trip");
    if ("driverId" in by) this.assertDriver(trip, by.driverId);
    this.transition(trip, "CANCELLED");
    trip.cancelReason = reason;
    const assigned = trip.driverId;
    await this.expireOffer(trip);
    if (assigned) await this.releaseDriver(assigned);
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
