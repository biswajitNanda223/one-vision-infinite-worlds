import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { AppError } from "@ovw/common";
import { backends, bookingFor, uniqueShowId } from "./support.ts";
import type { Env } from "./support.ts";

const SEATS = ["A1", "A2", "A3", "A4"];

/**
 * The SAME behavioural suite runs against every SeatInventory implementation.
 * If a backend passes, it honours the contract the booking service relies on.
 * (pg/redis are skipped unless DATABASE_URL / REDIS_URL are set.)
 */
for (const backend of backends) {
  describe(
    `SeatInventory contract: ${backend.name}`,
    { skip: !backend.available },
    () => {
      async function withEnv(
        fn: (env: Env, show: string) => Promise<void>,
      ): Promise<void> {
        const env = await backend.make();
        try {
          const show = uniqueShowId();
          await env.prepareShow(show, SEATS);
          await fn(env, show);
        } finally {
          await env.close();
        }
      }

      test("50 users racing for one seat: exactly one wins, the rest get CONFLICT", () =>
        withEnv(async ({ inv }, show) => {
          const results = await Promise.allSettled(
            Array.from({ length: 50 }, (_, i) => inv.hold(show, `u${i}`, ["A1"], 60_000)),
          );
          assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
          for (const r of results) {
            if (r.status === "rejected")
              assert.equal((r.reason as AppError).code, "CONFLICT");
          }
        }));

      test("hold is all-or-nothing: a conflicting seat leaves the others untouched", () =>
        withEnv(async ({ inv }, show) => {
          await inv.hold(show, "u1", ["A2"], 60_000);
          await assert.rejects(inv.hold(show, "u2", ["A1", "A2", "A3"], 60_000), {
            code: "CONFLICT",
          });
          const map = Object.fromEntries(
            (await inv.availability(show)).map((s) => [s.seatId, s.status]),
          );
          assert.deepEqual(map, {
            A1: "AVAILABLE",
            A2: "HELD",
            A3: "AVAILABLE",
            A4: "AVAILABLE",
          });
        }));

      test("overlapping multi-seat requests in opposite order: one winner, no deadlock", () =>
        withEnv(async ({ inv }, show) => {
          const [a, b] = await Promise.allSettled([
            inv.hold(show, "u1", ["A1", "A2"], 60_000),
            inv.hold(show, "u2", ["A2", "A1"], 60_000),
          ]);
          assert.equal([a, b].filter((r) => r.status === "fulfilled").length, 1);
        }));

      test("40 random overlapping requests: winners are disjoint and every loser is a clean CONFLICT", () =>
        withEnv(async ({ inv }, show) => {
          const orders = Array.from({ length: 40 }, (_, i) => {
            const pick = SEATS.filter((_, j) => (i * 7 + j * 3) % 5 < 3);
            return (pick.length ? pick : ["A1"]).sort(() => (i % 2 ? 1 : -1));
          });
          const results = await Promise.allSettled(
            orders.map((seats, i) => inv.hold(show, `u${i}`, seats, 60_000)),
          );
          const seen = new Set<string>();
          for (const r of results) {
            if (r.status === "fulfilled") {
              for (const s of r.value.seatIds) {
                assert.ok(!seen.has(s), `seat ${s} granted twice`);
                seen.add(s);
              }
            } else {
              assert.equal((r.reason as AppError).code, "CONFLICT", String(r.reason));
            }
          }
        }));

      test("an expired hold behaves as AVAILABLE immediately, with no sweeper", () =>
        withEnv(async ({ inv, clock }, show) => {
          await inv.hold(show, "u1", ["A1"], 1_000);
          clock.advance(1_000);
          const h = await inv.hold(show, "u2", ["A1"], 1_000);
          assert.equal(h.userId, "u2");
        }));

      test("beginPayment freezes a hold so it cannot expire mid-payment", () =>
        withEnv(async ({ inv, clock }, show) => {
          const h = await inv.hold(show, "u1", ["A1"], 1_000);
          await inv.beginPayment(h.id, "u1", 120_000);
          clock.advance(60_000); // original TTL long gone
          await assert.rejects(inv.hold(show, "u2", ["A1"], 1_000), { code: "CONFLICT" });
          await inv.confirm(h.id, bookingFor(h, "bkg_1", "k1"));
          const map = await inv.availability(show);
          assert.equal(map.find((s) => s.seatId === "A1")?.status, "BOOKED");
        }));

      test("beginPayment rejects other users, expired holds and unknown holds", () =>
        withEnv(async ({ inv, clock }, show) => {
          const h = await inv.hold(show, "u1", ["A1"], 1_000);
          await assert.rejects(inv.beginPayment(h.id, "u2", 1_000), {
            code: "FORBIDDEN",
          });
          clock.advance(1_000);
          await assert.rejects(inv.beginPayment(h.id, "u1", 1_000), { code: "EXPIRED" });
          await assert.rejects(inv.beginPayment("hld_nope", "u1", 1_000), {
            code: "NOT_FOUND",
          });
        }));

      test("release is idempotent and frees seats; sweeper expires lapsed holds", () =>
        withEnv(async ({ inv, clock }, show) => {
          const h1 = await inv.hold(show, "u1", ["A1"], 60_000);
          await inv.release(h1.id);
          await inv.release(h1.id);
          await inv.hold(show, "u2", ["A1"], 1_000);
          clock.advance(1_000);
          assert.equal(await inv.sweepExpired(), 1);
          assert.equal(await inv.sweepExpired(), 0);
        }));

      test("only the holder may release a hold early; release stays idempotent", () =>
        withEnv(async ({ inv }, show) => {
          const h = await inv.hold(show, "u1", ["A1"], 60_000);
          await assert.rejects(inv.release(h.id, "u2"), { code: "FORBIDDEN" });
          await assert.rejects(inv.hold(show, "u2", ["A1"], 1), { code: "CONFLICT" }); // still held by u1
          await inv.release(h.id, "u1");
          await inv.release(h.id, "u1"); // again: harmless
          await inv.release("hld_unknown", "u1"); // unknown: harmless
          assert.equal((await inv.hold(show, "u2", ["A1"], 1_000)).userId, "u2");
        }));

      test("input errors: unknown seat, unknown show, duplicate/empty seats", () =>
        withEnv(async ({ inv }, show) => {
          await assert.rejects(inv.hold(show, "u1", ["ZZ"], 1), { code: "INVALID" });
          await assert.rejects(inv.hold("shw_missing", "u1", ["A1"], 1), {
            code: "NOT_FOUND",
          });
          await assert.rejects(inv.hold(show, "u1", ["A1", "A1"], 1), {
            code: "INVALID",
          });
          await assert.rejects(inv.hold(show, "u1", [], 1), { code: "INVALID" });
          await assert.rejects(inv.availability("shw_missing"), { code: "NOT_FOUND" });
        }));

      test("confirm is atomic + idempotent per hold; booking is retrievable", () =>
        withEnv(async ({ inv }, show) => {
          const h = await inv.hold(show, "u1", ["A1", "A2"], 60_000);
          await inv.beginPayment(h.id, "u1", 60_000);
          const first = await inv.confirm(h.id, bookingFor(h, "bkg_1", "k1"));
          const retry = await inv.confirm(h.id, bookingFor(h, "bkg_2", "k1")); // retry builds a NEW id
          assert.equal(retry.id, first.id, "retry must return the original booking");
          assert.equal((await inv.getBooking(first.id))?.amount, 20_000);
          assert.equal((await inv.findBookingByHold(h.id))?.id, first.id);
          assert.equal(await inv.getBooking("bkg_missing"), undefined);
        }));

      test("confirm requires a PAYING hold; a released hold cannot be confirmed", () =>
        withEnv(async ({ inv }, show) => {
          const h = await inv.hold(show, "u1", ["A1"], 60_000);
          await assert.rejects(inv.confirm(h.id, bookingFor(h, "bkg_1", "k1")), {
            code: "CONFLICT",
          });
          await inv.beginPayment(h.id, "u1", 60_000);
          await inv.release(h.id);
          await assert.rejects(inv.confirm(h.id, bookingFor(h, "bkg_1", "k1")), {
            code: "CONFLICT",
          });
        }));

      test("same idempotency key for a different hold is rejected", () =>
        withEnv(async ({ inv }, show) => {
          const h1 = await inv.hold(show, "u1", ["A1"], 60_000);
          const h2 = await inv.hold(show, "u1", ["A2"], 60_000);
          await inv.beginPayment(h1.id, "u1", 60_000);
          await inv.beginPayment(h2.id, "u1", 60_000);
          await inv.confirm(h1.id, bookingFor(h1, "bkg_1", "same"));
          await assert.rejects(inv.confirm(h2.id, bookingFor(h2, "bkg_2", "same")), {
            code: "INVALID",
          });
          // and the failed confirm did not leave h2's seats booked
          const map = Object.fromEntries(
            (await inv.availability(show)).map((s) => [s.seatId, s.status]),
          );
          assert.equal(map["A2"], "HELD");
        }));

      test("cancelBooking frees seats, is idempotent, and reports who changed it", () =>
        withEnv(async ({ inv }, show) => {
          const h = await inv.hold(show, "u1", ["A3"], 60_000);
          await inv.beginPayment(h.id, "u1", 60_000);
          const b = await inv.confirm(h.id, bookingFor(h, "bkg_1", "k1"));
          const one = await inv.cancelBooking(b.id);
          const two = await inv.cancelBooking(b.id);
          assert.deepEqual([one.changed, two.changed], [true, false]);
          assert.equal(one.booking.status, "CANCELLED");
          assert.equal((await inv.getBooking(b.id))?.status, "CANCELLED");
          const map = Object.fromEntries(
            (await inv.availability(show)).map((s) => [s.seatId, s.status]),
          );
          assert.equal(map["A3"], "AVAILABLE");
          await assert.rejects(inv.cancelBooking("bkg_missing"), { code: "NOT_FOUND" });
          // seat is sellable again
          await inv.hold(show, "u2", ["A3"], 60_000);
        }));
    },
  );
}
