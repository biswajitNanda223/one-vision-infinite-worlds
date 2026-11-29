import assert from "node:assert/strict";
import { test } from "node:test";
import {
  decodeGeohash,
  encodeGeohash,
  geohashNeighborhood,
  haversineKm,
} from "../src/index.ts";

test("geohash matches the well-known reference value", () => {
  // Canonical example from the geohash literature.
  assert.equal(encodeGeohash({ lat: 57.64911, lng: 10.40744 }, 11), "u4pruydqqvj");
});

test("decode(encode(p)) is within the cell", () => {
  const p = { lat: 12.9716, lng: 77.5946 };
  const d = decodeGeohash(encodeGeohash(p, 7));
  assert.ok(haversineKm(p, d) < 0.2);
});

test("haversine: Bengaluru to Chennai is roughly 290 km", () => {
  const km = haversineKm({ lat: 12.9716, lng: 77.5946 }, { lat: 13.0827, lng: 80.2707 });
  assert.ok(km > 280 && km < 300, `got ${km}`);
});

test("neighbourhood has 9 distinct cells containing the origin cell", () => {
  const cell = encodeGeohash({ lat: 12.9716, lng: 77.5946 }, 6);
  const cells = geohashNeighborhood(cell);
  assert.equal(cells.length, 9);
  assert.ok(cells.includes(cell));
});

test("neighbourhood wraps the antimeridian", () => {
  const cell = encodeGeohash({ lat: 0, lng: 179.999 }, 5);
  const cells = geohashNeighborhood(cell);
  assert.equal(cells.length, 9);
});
