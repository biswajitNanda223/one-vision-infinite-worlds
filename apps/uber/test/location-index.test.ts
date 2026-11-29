import assert from "node:assert/strict";
import { test } from "node:test";
import { haversineKm } from "@ovw/geo";
import { DriverLocationIndex } from "../src/location-index.ts";

const MG_ROAD = { lat: 12.9755, lng: 77.6065 };
/** Move `km` north of a point (1 degree latitude ~ 111.19 km). */
const north = (p: { lat: number; lng: number }, km: number) => ({
  lat: p.lat + km / 111.19,
  lng: p.lng,
});

test("nearby returns only drivers inside the radius, nearest first", () => {
  const idx = new DriverLocationIndex();
  idx.upsert({
    driverId: "far",
    location: north(MG_ROAD, 4.5),
    vehicleType: "MINI",
    available: true,
  });
  idx.upsert({
    driverId: "near",
    location: north(MG_ROAD, 0.5),
    vehicleType: "MINI",
    available: true,
  });
  idx.upsert({
    driverId: "mid",
    location: north(MG_ROAD, 2),
    vehicleType: "MINI",
    available: true,
  });
  idx.upsert({
    driverId: "outside",
    location: north(MG_ROAD, 9),
    vehicleType: "MINI",
    available: true,
  });
  const hits = idx.nearby(MG_ROAD, 5, "MINI", 10);
  assert.deepEqual(
    hits.map((h) => h.driverId),
    ["near", "mid", "far"],
  );
});

test("filters by vehicle type and availability", () => {
  const idx = new DriverLocationIndex();
  idx.upsert({
    driverId: "auto",
    location: north(MG_ROAD, 1),
    vehicleType: "AUTO",
    available: true,
  });
  idx.upsert({
    driverId: "busy",
    location: north(MG_ROAD, 1),
    vehicleType: "MINI",
    available: false,
  });
  assert.deepEqual(idx.nearby(MG_ROAD, 5, "MINI", 10), []);
  idx.setAvailable("busy", true);
  assert.deepEqual(
    idx.nearby(MG_ROAD, 5, "MINI", 10).map((h) => h.driverId),
    ["busy"],
  );
});

test("a driver just across a cell border is still found (neighbour cells are scanned)", () => {
  // Brute-force cross-check: for many random points the index must equal exact search.
  const idx = new DriverLocationIndex();
  const all: { id: string; p: { lat: number; lng: number } }[] = [];
  let seed = 42;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
  for (let i = 0; i < 400; i++) {
    const p = { lat: 12.9 + rnd() * 0.15, lng: 77.5 + rnd() * 0.15 };
    all.push({ id: `d${i}`, p });
    idx.upsert({ driverId: `d${i}`, location: p, vehicleType: "MINI", available: true });
  }
  for (let q = 0; q < 20; q++) {
    const origin = { lat: 12.9 + rnd() * 0.15, lng: 77.5 + rnd() * 0.15 };
    const expected = all
      .filter((d) => haversineKm(origin, d.p) <= 3)
      .map((d) => d.id)
      .sort();
    const got = idx
      .nearby(origin, 3, "MINI", 1000)
      .map((h) => h.driverId)
      .sort();
    assert.deepEqual(got, expected);
  }
});

test("moving a driver across cells updates the index; removed drivers vanish", () => {
  const idx = new DriverLocationIndex();
  idx.upsert({ driverId: "d", location: MG_ROAD, vehicleType: "MINI", available: true });
  idx.upsert({
    driverId: "d",
    location: north(MG_ROAD, 30),
    vehicleType: "MINI",
    available: true,
  });
  assert.equal(idx.nearby(MG_ROAD, 5, "MINI", 5).length, 0);
  assert.equal(idx.nearby(north(MG_ROAD, 30), 1, "MINI", 5).length, 1);
  idx.remove("d");
  assert.equal(idx.size, 0);
});
