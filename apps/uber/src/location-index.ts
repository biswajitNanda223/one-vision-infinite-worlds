import { encodeGeohash, geohashBounds, geohashNeighborhood, haversineKm } from "@ovw/geo";
import type { LatLng } from "@ovw/geo";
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
 * In-memory stand-in for the geospatial index. Production options (docs 03-geo-index):
 * Redis GEO / sharded geohash buckets, or H3 cells in an in-memory service sharded by cell.
 *
 * Shape: cell -> set of driverIds, plus driverId -> entry. Moving a driver is O(1):
 * remove from the old cell bucket, add to the new one.
 */
export class DriverLocationIndex {
  private readonly cells = new Map<string, Set<string>>();
  private readonly drivers = new Map<string, IndexedDriver & { cell: string }>();

  upsert(entry: IndexedDriver): void {
    const cell = encodeGeohash(entry.location, INDEX_PRECISION);
    const prev = this.drivers.get(entry.driverId);
    if (prev && prev.cell !== cell) this.cells.get(prev.cell)?.delete(entry.driverId);
    let bucket = this.cells.get(cell);
    if (!bucket) this.cells.set(cell, (bucket = new Set()));
    bucket.add(entry.driverId);
    this.drivers.set(entry.driverId, { ...entry, cell });
  }

  remove(driverId: string): void {
    const prev = this.drivers.get(driverId);
    if (!prev) return;
    this.cells.get(prev.cell)?.delete(driverId);
    this.drivers.delete(driverId);
  }

  setAvailable(driverId: string, available: boolean): void {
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
    let frontier = new Set([centre]);
    const seen = new Set([centre]);
    for (let r = 0; r < rings; r++) {
      const next = new Set<string>();
      for (const cell of frontier) {
        for (const n of geohashNeighborhood(cell)) {
          if (!seen.has(n)) {
            seen.add(n);
            next.add(n);
          }
        }
      }
      frontier = next;
    }
    return [...seen];
  }

  /** Available drivers of `vehicleType` within `radiusKm`, nearest first. */
  nearby(
    origin: LatLng,
    radiusKm: number,
    vehicleType: VehicleType,
    limit: number,
  ): Nearby[] {
    const out: Nearby[] = [];
    for (const cell of this.cellsCovering(origin, radiusKm)) {
      for (const id of this.cells.get(cell) ?? []) {
        const d = this.drivers.get(id);
        if (!d || !d.available || d.vehicleType !== vehicleType) continue;
        const distanceKm = haversineKm(origin, d.location);
        if (distanceKm <= radiusKm) out.push({ driverId: id, distanceKm });
      }
    }
    return out.sort((a, b) => a.distanceKm - b.distanceKm).slice(0, limit);
  }

  /** Supply signal for surge pricing. */
  countAvailableNear(origin: LatLng, radiusKm: number): number {
    let n = 0;
    for (const cell of this.cellsCovering(origin, radiusKm)) {
      for (const id of this.cells.get(cell) ?? []) {
        const d = this.drivers.get(id);
        if (d?.available && haversineKm(origin, d.location) <= radiusKm) n++;
      }
    }
    return n;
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
