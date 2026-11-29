import assert from "node:assert/strict";
import { test } from "node:test";
import { AppError, ManualClock } from "@ovw/common";
import { InMemorySeatInventory } from "../src/inventory.ts";

async function setup() {
  const clock = new ManualClock(1_000);
  const inv = new InMemorySeatInventory(clock);
  await inv.initShow("s1", ["A1", "A2", "A3", "A4"]);
  return { clock, inv };
}

test("two users racing for the same seat: exactly one wins", async () => {
  const { inv } = await setup();
  const results = await Promise.allSettled(
    Array.from({ length: 50 }, (_, i) => inv.hold("s1", `u${i}`, ["A1"], 60_000)),
  );
  const winners = results.filter((r) => r.status === "fulfilled");
  const losers = results.filter((r) => r.status === "rejected");
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 49);
  for (const l of losers) {
    assert.equal((l as PromiseRejectedResult).reason.code, "CONFLICT");
  }
});

test("hold is all-or-nothing: a conflicting seat leaves the others untouched", async () => {
  const { inv } = await setup();
  await inv.hold("s1", "u1", ["A2"], 60_000);
  await assert.rejects(inv.hold("s1", "u2", ["A1", "A2", "A3"], 60_000), {
    code: "CONFLICT",
  });
  const map = Object.fromEntries(
    (await inv.availability("s1")).map((s) => [s.seatId, s.status]),
  );
  assert.deepEqual(map, {
    A1: "AVAILABLE",
    A2: "HELD",
    A3: "AVAILABLE",
    A4: "AVAILABLE",
  });
});

test("overlapping multi-seat requests never partially succeed (deadlock-free)", async () => {
  const { inv } = await setup();
  const [a, b] = await Promise.allSettled([
    inv.hold("s1", "u1", ["A1", "A2"], 60_000),
    inv.hold("s1", "u2", ["A2", "A1"], 60_000),
  ]);
  assert.equal([a, b].filter((r) => r.status === "fulfilled").length, 1);
});

test("an expired hold behaves as AVAILABLE immediately, with no sweeper", async () => {
  const { clock, inv } = await setup();
  await inv.hold("s1", "u1", ["A1"], 1_000);
  clock.advance(1_000);
  const h = await inv.hold("s1", "u2", ["A1"], 1_000);
  assert.equal(h.userId, "u2");
});

test("beginPayment freezes a hold so it cannot expire mid-payment", async () => {
  const { clock, inv } = await setup();
  const h = await inv.hold("s1", "u1", ["A1"], 1_000);
  await inv.beginPayment(h.id, "u1", 120_000);
  clock.advance(60_000); // original TTL long gone
  await assert.rejects(inv.hold("s1", "u2", ["A1"], 1_000), { code: "CONFLICT" });
  await inv.confirm(h.id, "bkg_1");
  const map = await inv.availability("s1");
  assert.equal(map.find((s) => s.seatId === "A1")?.status, "BOOKED");
});

test("beginPayment rejects expired holds and other users", async () => {
  const { clock, inv } = await setup();
  const h = await inv.hold("s1", "u1", ["A1"], 1_000);
  await assert.rejects(inv.beginPayment(h.id, "u2", 1_000), { code: "FORBIDDEN" });
  clock.advance(1_000);
  await assert.rejects(inv.beginPayment(h.id, "u1", 1_000), { code: "EXPIRED" });
});

test("release is idempotent and frees seats; sweeper counts lapsed holds", async () => {
  const { clock, inv } = await setup();
  const h1 = await inv.hold("s1", "u1", ["A1"], 60_000);
  await inv.release(h1.id);
  await inv.release(h1.id);
  await inv.hold("s1", "u2", ["A1"], 1_000);
  clock.advance(1_000);
  assert.equal(await inv.sweepExpired(), 1);
});

test("errors are AppError instances", async () => {
  const { inv } = await setup();
  await assert.rejects(
    inv.hold("s1", "u1", ["ZZ"], 1),
    (e) => e instanceof AppError && e.code === "INVALID",
  );
  await assert.rejects(inv.hold("nope", "u1", ["A1"], 1), { code: "NOT_FOUND" });
});
