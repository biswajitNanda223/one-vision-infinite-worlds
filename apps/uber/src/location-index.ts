import { encodeGeohash, geohashBounds, geohashNeighborhood, haversineKm } from "@ovw/geo";
import type { GeohashBounds, LatLng } from "@ovw/geo";
import type { VehicleType } from "./types.ts";

/** Precision 5 cells are ~4.9 km x 4.9 km: a good unit for city-scale dispatch. */
export const INDEX_PRECISION = 5;
const MAX_RINGS = 3;

export interface IndexedDriver {
  driverId: string;
  location: LatLng;
  vehicleType: VehicleType;
  available: boolean;
}

export interface Nearby {
  driverId: string;
  distanceKm: number;
}

/**
 * Port for the live driver index. Async because the production implementation is Redis
 * GEO (network I/O). Queries only ever return AVAILABLE drivers.
 */
export interface DriverIndex {
  upsert(entry: IndexedDriver, now: number): Promise<void>;
  remove(driverId: string): Promise<void>;
  setAvailable(driverId: string, available: boolean): Promise<void>;
  /** Available drivers of `vehicleType` within `radiusKm`, nearest first. */
  nearby(
    origin: LatLng,
    radiusKm: number,
    vehicleType: VehicleType,
    limit: number,
  ): Promise<Nearby[]>;
  /** Supply signal for surge pricing (all vehicle types). */
  countAvailableNear(origin: LatLng, radiusKm: number): Promise<number>;
  /**
   * Drop AVAILABLE drivers not heard from since `now - maxAgeMs` (app killed, tunnel, dead
   * phone). Returns the evicted driver ids so the caller can mark them offline.
   */
  evictStale(now: number, maxAgeMs: number): Promise<string[]>;
}

interface Entry extends IndexedDriver {
  cell: string;
  seenAt: number;
}

/**
 * In-memory implementation. Production option: RedisDriverIndex (redis-index.ts), or an
 * H3/geohash grid sharded by cell (docs 03-geo-index).
 *
 * Shape: cell -> set of driverIds, plus driverId -> entry. Moving a driver is O(1): remove
 * from the old cell bucket, add to the new one.
 */
export class DriverLocationIndex implements DriverIndex {
  private readonly cells = new Map<string, Set<string>>();
  private readonly drivers = new Map<string, Entry>();
  private readonly ringCache = new Map<string, string[]>();
  private readonly boundsCache = new Map<string, GeohashBounds>();

  async upsert(entry: IndexedDriver, now = 0): Promise<void> {
    const cell = encodeGeohash(entry.location, INDEX_PRECISION);
    const prev = this.drivers.get(entry.driverId);
    if (prev && prev.cell !== cell) this.cells.get(prev.cell)?.delete(entry.driverId);
    let bucket = this.cells.get(cell);
    if (!bucket) this.cells.set(cell, (bucket = new Set()));
    bucket.add(entry.driverId);
    this.drivers.set(entry.driverId, { ...entry, cell, seenAt: now });
  }

  async remove(driverId: string): Promise<void> {
    const prev = this.drivers.get(driverId);
    if (!prev) return;
    this.cells.get(prev.cell)?.delete(driverId);
    this.drivers.delete(driverId);
  }

  async setAvailable(driverId: string, available: boolean): Promise<void> {
    const d = this.drivers.get(driverId);
    if (d) d.available = available;
  }

  /** Cells to scan so that every point within `radiusKm` of `origin` is covered. */
  cellsCovering(origin: LatLng, radiusKm: number): string[] {
    const centre = encodeGeohash(origin, INDEX_PRECISION);
    const rings = Math.min(
      MAX_RINGS,
      Math.max(1, Math.ceil(radiusKm / minCellSideKm(centre))),
    );
    // The ring expansion depends only on (cell, rings), so it is computed once per cell.
    const ringKey = `${centre}:${rings}`;
    let block = this.ringCache.get(ringKey);
    if (!block) {
      block = expandRings(centre, rings);
      if (this.ringCache.size > 50_000) this.ringCache.clear(); // bound memory
      this.ringCache.set(ringKey, block);
    }
    // The block is a SQUARE around the origin cell but the search area is a CIRCLE: drop cells
    // whose nearest edge is already farther than the radius. This keeps a query from computing
    // thousands of pointless distances.
    return block.filter((cell) => this.minDistanceToCellKm(origin, cell) <= radiusKm);
  }

  private minDistanceToCellKm(origin: LatLng, cell: string): number {
    let b = this.boundsCache.get(cell);
    if (!b) {
      b = geohashBounds(cell);
      this.boundsCache.set(cell, b);
    }
    // Closest point of the cell rectangle to the origin (clamp each coordinate).
    const nearest = {
      lat: Math.min(Math.max(origin.lat, b.latMin), b.latMax),
      lng: Math.min(Math.max(origin.lng, b.lngMin), b.lngMax),
    };
    return haversineKm(origin, nearest);
  }

  /** Every driver stored in a cell that could be within `radiusKm` of `origin`. */
  private *candidates(origin: LatLng, radiusKm: number): Generator<Entry> {
    for (const cell of this.cellsCovering(origin, radiusKm)) {
      for (const id of this.cells.get(cell) ?? []) {
        const d = this.drivers.get(id);
        if (d) yield d;
      }
    }
  }

  async nearby(
    origin: LatLng,
    radiusKm: number,
    vehicleType: VehicleType,
    limit: number,
  ): Promise<Nearby[]> {
    const out: Nearby[] = [];
    for (const d of this.candidates(origin, radiusKm)) {
      if (!d.available || d.vehicleType !== vehicleType) continue;
      const distanceKm = haversineKm(origin, d.location);
      if (distanceKm <= radiusKm) out.push({ driverId: d.driverId, distanceKm });
    }
    return out.sort((a, b) => a.distanceKm - b.distanceKm).slice(0, limit);
  }

  async countAvailableNear(origin: LatLng, radiusKm: number): Promise<number> {
    let n = 0;
    for (const d of this.candidates(origin, radiusKm)) {
      if (d.available && haversineKm(origin, d.location) <= radiusKm) n++;
    }
    return n;
  }

  async evictStale(now: number, maxAgeMs: number): Promise<string[]> {
    const evicted: string[] = [];
    for (const [id, d] of this.drivers) {
      if (d.available && d.seenAt <= now - maxAgeMs) evicted.push(id);
    }
    for (const id of evicted) await this.remove(id);
    return evicted;
  }

  get size(): number {
    return this.drivers.size;
  }
}

/** Smaller of the cell's height/width in km (width shrinks with latitude). */
function minCellSideKm(cell: string): number {
  const b = geohashBounds(cell);
  const midLat = (b.latMin + b.latMax) / 2;
  const height = haversineKm(
    { lat: b.latMin, lng: b.lngMin },
    { lat: b.latMax, lng: b.lngMin },
  );
  const width = haversineKm(
    { lat: midLat, lng: b.lngMin },
    { lat: midLat, lng: b.lngMax },
  );
  return Math.min(height, width);
}

/** The cell plus `rings` layers of neighbours around it (breadth-first). */
function expandRings(centre: string, rings: number): string[] {
  const seen = new Set([centre]);
  let frontier = [centre];
  for (let r = 0; r < rings; r++) {
    const next: string[] = [];
    for (const n of frontier.flatMap((cell) => geohashNeighborhood(cell))) {
      if (!seen.has(n)) {
        seen.add(n);
        next.push(n);
      }
    }
    frontier = next;
  }
  return [...seen];
}
