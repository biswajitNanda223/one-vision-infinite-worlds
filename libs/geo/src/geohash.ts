import type { LatLng } from "./haversine.ts";

const BASE32 = "0123456789bcdefghjkmnpqrstuvwxyz";

export interface GeohashBounds {
  latMin: number;
  latMax: number;
  lngMin: number;
  lngMax: number;
}

/** Encode a point into a geohash of `precision` characters (1–12). */
export function encodeGeohash(point: LatLng, precision: number): string {
  if (!Number.isInteger(precision) || precision < 1 || precision > 12) {
    throw new RangeError("precision must be an integer in [1, 12]");
  }
  const lat = [-90, 90] as [number, number];
  const lng = [-180, 180] as [number, number];
  let hash = "";
  let bits = 0;
  let ch = 0;
  let evenBit = true;
  while (hash.length < precision) {
    const range = evenBit ? lng : lat;
    const value = evenBit ? point.lng : point.lat;
    const mid = (range[0] + range[1]) / 2;
    ch <<= 1;
    if (value >= mid) {
      ch |= 1;
      range[0] = mid;
    } else {
      range[1] = mid;
    }
    evenBit = !evenBit;
    if (++bits === 5) {
      hash += BASE32.charAt(ch);
      bits = 0;
      ch = 0;
    }
  }
  return hash;
}

export function geohashBounds(hash: string): GeohashBounds {
  const lat = [-90, 90] as [number, number];
  const lng = [-180, 180] as [number, number];
  let evenBit = true;
  for (const c of hash) {
    const idx = BASE32.indexOf(c);
    if (idx < 0) throw new RangeError(`invalid geohash character: ${c}`);
    for (let bit = 4; bit >= 0; bit--) {
      const range = evenBit ? lng : lat;
      const mid = (range[0] + range[1]) / 2;
      if ((idx >> bit) & 1) range[0] = mid;
      else range[1] = mid;
      evenBit = !evenBit;
    }
  }
  return { latMin: lat[0], latMax: lat[1], lngMin: lng[0], lngMax: lng[1] };
}

export function decodeGeohash(hash: string): LatLng {
  const b = geohashBounds(hash);
  return { lat: (b.latMin + b.latMax) / 2, lng: (b.lngMin + b.lngMax) / 2 };
}

/**
 * The cell itself plus its 8 neighbours. Searching only the user's own cell
 * misses drivers just across a cell border, so we always scan the 3x3 block.
 */
export function geohashNeighborhood(hash: string): string[] {
  const b = geohashBounds(hash);
  const centre = decodeGeohash(hash);
  const dLat = b.latMax - b.latMin;
  const dLng = b.lngMax - b.lngMin;
  const out = new Set<string>();
  for (const i of [-1, 0, 1]) {
    for (const j of [-1, 0, 1]) {
      const lat = centre.lat + i * dLat;
      if (lat < -90 || lat > 90) continue; // no wrap over the poles
      let lng = centre.lng + j * dLng;
      if (lng > 180) lng -= 360; // wrap over the antimeridian
      if (lng < -180) lng += 360;
      out.add(encodeGeohash({ lat, lng }, hash.length));
    }
  }
  return [...out];
}
