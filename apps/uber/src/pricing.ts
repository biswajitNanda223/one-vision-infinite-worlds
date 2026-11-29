import type { Clock } from "@ovw/common";
import { encodeGeohash } from "@ovw/geo";
import type { LatLng } from "@ovw/geo";
import type { DriverLocationIndex } from "./location-index.ts";
import type { Money, VehicleType } from "./types.ts";

export interface RateCard {
  base: Money;
  perKm: Money;
  perMin: Money;
  minFare: Money;
}

export const RATE_CARDS: Record<VehicleType, RateCard> = {
  AUTO: { base: 2_500, perKm: 1_100, perMin: 100, minFare: 3_000 },
  MINI: { base: 4_000, perKm: 1_200, perMin: 150, minFare: 5_000 },
  SEDAN: { base: 6_000, perKm: 1_600, perMin: 200, minFare: 8_000 },
};

export const AVG_CITY_SPEED_KMH = 25;
export const MAX_SURGE = 3;

export function estimateDurationMin(distanceKm: number): number {
  return (distanceKm / AVG_CITY_SPEED_KMH) * 60;
}

/** fare = max(minFare, base + perKm*km + perMin*min) * surge, rounded to whole minor units. */
export function computeFare(
  card: RateCard,
  distanceKm: number,
  durationMin: number,
  surge: number,
): Money {
  const raw = card.base + card.perKm * distanceKm + card.perMin * durationMin;
  return Math.round(Math.max(card.minFare, raw) * surge);
}

/**
 * Surge = demand / supply in the pickup area, over a sliding window.
 *   demand = trip requests started in this cell in the last `windowMs`
 *   supply = available drivers within `radiusKm`
 * ratio <= 1  -> 1.0x. Above that every extra unit of ratio adds 0.5x, rounded to 0.1x, capped.
 * The multiplier is LOCKED into the quote when the rider requests (upfront pricing).
 */
export class SurgeTracker {
  private readonly requests = new Map<string, number[]>();
  private readonly clock: Clock;
  private readonly index: DriverLocationIndex;
  private readonly windowMs: number;
  private readonly radiusKm: number;

  constructor(opts: {
    clock: Clock;
    index: DriverLocationIndex;
    windowMs?: number;
    radiusKm?: number;
  }) {
    this.clock = opts.clock;
    this.index = opts.index;
    this.windowMs = opts.windowMs ?? 5 * 60_000;
    this.radiusKm = opts.radiusKm ?? 3;
  }

  recordRequest(at: LatLng): void {
    const cell = encodeGeohash(at, 5);
    const list = this.requests.get(cell) ?? [];
    list.push(this.clock.now());
    this.requests.set(cell, list);
  }

  multiplier(at: LatLng): number {
    const cell = encodeGeohash(at, 5);
    const cutoff = this.clock.now() - this.windowMs;
    const recent = (this.requests.get(cell) ?? []).filter((t) => t > cutoff);
    this.requests.set(cell, recent);
    const supply = Math.max(1, this.index.countAvailableNear(at, this.radiusKm));
    const ratio = recent.length / supply;
    if (ratio <= 1) return 1;
    return Math.min(MAX_SURGE, Math.round((1 + (ratio - 1) * 0.5) * 10) / 10);
  }
}
