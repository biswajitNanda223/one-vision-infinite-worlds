import assert from "node:assert/strict";
import { test } from "node:test";
import { ManualClock } from "@ovw/common";
import { DriverLocationIndex } from "../src/location-index.ts";
import { RATE_CARDS, SurgeTracker, computeFare } from "../src/pricing.ts";
import { PICKUP as P } from "./support.ts";

test("fare = base + distance + time, with a minimum fare", () => {
  const card = RATE_CARDS.MINI;
  assert.equal(computeFare(card, 10, 24, 1), 4_000 + 12_000 + 3_600);
  assert.equal(computeFare(card, 0.2, 1, 1), card.minFare);
  assert.equal(computeFare(card, 10, 24, 1.5), Math.round(19_600 * 1.5));
});

async function surgeSetup(drivers: number) {
  const clock = new ManualClock(0);
  const index = new DriverLocationIndex();
  for (let i = 0; i < drivers; i++) {
    await index.upsert(
      { driverId: `d${i}`, location: P, vehicleType: "MINI", available: true },
      0,
    );
  }
  return { clock, tracker: new SurgeTracker({ clock, index }) };
}

test("no surge when supply covers demand", async () => {
  const { tracker } = await surgeSetup(5);
  for (let i = 0; i < 4; i++) tracker.recordRequest(P);
  assert.equal(await tracker.multiplier(P), 1);
});

test("surge rises with demand/supply ratio and is capped at 3x", async () => {
  const { tracker } = await surgeSetup(2);
  for (let i = 0; i < 4; i++) tracker.recordRequest(P); // ratio 2 -> 1.5x
  assert.equal(await tracker.multiplier(P), 1.5);
  for (let i = 0; i < 100; i++) tracker.recordRequest(P);
  assert.equal(await tracker.multiplier(P), 3);
});

test("surge decays as old requests leave the window", async () => {
  const { clock, tracker } = await surgeSetup(1);
  for (let i = 0; i < 5; i++) tracker.recordRequest(P);
  assert.ok((await tracker.multiplier(P)) > 1);
  clock.advance(5 * 60_000 + 1);
  assert.equal(await tracker.multiplier(P), 1);
});

test("no drivers at all is treated as supply of 1, not a divide-by-zero", async () => {
  const { tracker } = await surgeSetup(0);
  tracker.recordRequest(P);
  tracker.recordRequest(P);
  assert.equal(await tracker.multiplier(P), 1.5);
});
