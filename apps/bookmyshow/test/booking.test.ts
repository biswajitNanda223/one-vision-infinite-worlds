import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { BookingService } from "../src/booking-service.ts";
import { FakePaymentGateway } from "../src/payments.ts";
import { backends } from "./support.ts";
import type { Env } from "./support.ts";

const DAY = 24 * 3600_000;

for (const backend of backends) {
  describe(`BookingService on ${backend.name}`, { skip: !backend.available }, () => {
    async function withService(
      fn: (ctx: {
        svc: BookingService;
        env: Env;
        payments: FakePaymentGateway;
        make: () => BookingService;
      }) => Promise<void>,
    ): Promise<void> {
      const env = await backend.make();
      try {
        const catalog = await env.catalog(env.clock.now() + DAY);
        const payments = new FakePaymentGateway();
        const make = (): BookingService =>
          new BookingService({ catalog, inventory: env.inv, payments, clock: env.clock });
        const svc = make();
        await svc.openShow("shw_1");
        await fn({ svc, env, payments, make });
      } finally {
        await env.close();
      }
    }

    test("happy path: hold -> pay -> confirmed booking, priced by seat category", () =>
      withService(async ({ svc, payments }) => {
        const hold = await svc.createHold({
          userId: "u1",
          showId: "shw_1",
          seatIds: ["A1", "E1"],
        });
        assert.equal(hold.amount, 90_000 + 20_000);
        const booking = await svc.checkout({
          userId: "u1",
          holdId: hold.id,
          idempotencyKey: "k1",
          paymentToken: "tok_ok",
        });
        assert.equal(booking.status, "CONFIRMED");
        assert.equal(booking.amount, 110_000);
        assert.deepEqual(
          booking.seats.map((s) => [s.seatId, s.price]),
          [
            ["A1", 90_000],
            ["E1", 20_000],
          ],
        );
        assert.equal(payments.charges.length, 1);
        const map = await svc.seatMap("shw_1");
        assert.equal(map.find((s) => s.seatId === "A1")?.status, "BOOKED");
        assert.equal((await svc.getBooking(booking.id, "u1")).id, booking.id);
      }));

    test("3 concurrent retries with the same idempotency key charge exactly once", () =>
      withService(async ({ svc, payments }) => {
        const hold = await svc.createHold({
          userId: "u1",
          showId: "shw_1",
          seatIds: ["B1"],
        });
        const input = {
          userId: "u1",
          holdId: hold.id,
          idempotencyKey: "k1",
          paymentToken: "tok_ok",
        };
        const [a, b, c] = await Promise.all([
          svc.checkout(input),
          svc.checkout(input),
          svc.checkout(input),
        ]);
        assert.equal(a.id, b.id);
        assert.equal(b.id, c.id);
        assert.equal(payments.charges.length, 1);
        assert.equal((await svc.checkout(input)).id, a.id); // and again after completion
      }));

    test("retry hitting a DIFFERENT service instance still returns the same booking", () =>
      withService(async ({ svc, make, payments }) => {
        const hold = await svc.createHold({
          userId: "u1",
          showId: "shw_1",
          seatIds: ["B2"],
        });
        const input = {
          userId: "u1",
          holdId: hold.id,
          idempotencyKey: "k1",
          paymentToken: "tok_ok",
        };
        const first = await svc.checkout(input);
        const other = make(); // no shared in-process state: simulates another pod
        const again = await other.checkout(input);
        assert.equal(again.id, first.id);
        assert.equal(payments.charges.length, 1);
      }));

    test("same idempotency key for a different hold is rejected", () =>
      withService(async ({ svc }) => {
        const h1 = await svc.createHold({
          userId: "u1",
          showId: "shw_1",
          seatIds: ["B1"],
        });
        const h2 = await svc.createHold({
          userId: "u1",
          showId: "shw_1",
          seatIds: ["B2"],
        });
        await svc.checkout({
          userId: "u1",
          holdId: h1.id,
          idempotencyKey: "k",
          paymentToken: "t",
        });
        await assert.rejects(
          svc.checkout({
            userId: "u1",
            holdId: h2.id,
            idempotencyKey: "k",
            paymentToken: "t",
          }),
          { code: "INVALID" },
        );
      }));

    test("declined payment releases the seats for other buyers", () =>
      withService(async ({ svc }) => {
        const hold = await svc.createHold({
          userId: "u1",
          showId: "shw_1",
          seatIds: ["C1"],
        });
        await assert.rejects(
          svc.checkout({
            userId: "u1",
            holdId: hold.id,
            idempotencyKey: "k1",
            paymentToken: "tok_decline",
          }),
          { code: "PAYMENT_FAILED" },
        );
        const again = await svc.createHold({
          userId: "u2",
          showId: "shw_1",
          seatIds: ["C1"],
        });
        assert.equal(again.userId, "u2");
      }));

    test("paying after the hold expired fails and nothing is charged", () =>
      withService(async ({ svc, env, payments }) => {
        const hold = await svc.createHold({
          userId: "u1",
          showId: "shw_1",
          seatIds: ["D1"],
        });
        env.clock.advance(5 * 60_000 + 1);
        await assert.rejects(
          svc.checkout({
            userId: "u1",
            holdId: hold.id,
            idempotencyKey: "k1",
            paymentToken: "tok_ok",
          }),
          { code: "EXPIRED" },
        );
        assert.equal(payments.charges.length, 0);
      }));

    test("only 6 seats per booking; cannot hold a started show", () =>
      withService(async ({ svc, env }) => {
        await assert.rejects(
          svc.createHold({
            userId: "u1",
            showId: "shw_1",
            seatIds: ["A1", "A2", "A3", "A4", "A5", "A6", "A7"],
          }),
          { code: "INVALID" },
        );
        env.clock.advance(DAY + 1);
        await assert.rejects(
          svc.createHold({ userId: "u1", showId: "shw_1", seatIds: ["A1"] }),
          { code: "INVALID" },
        );
      }));

    test("cancel refunds exactly once, frees seats, is idempotent and owner-only", () =>
      withService(async ({ svc, payments }) => {
        const hold = await svc.createHold({
          userId: "u1",
          showId: "shw_1",
          seatIds: ["A2"],
        });
        const b = await svc.checkout({
          userId: "u1",
          holdId: hold.id,
          idempotencyKey: "k1",
          paymentToken: "t",
        });
        await assert.rejects(svc.cancel(b.id, "u2"), { code: "FORBIDDEN" });
        await Promise.all([
          svc.cancel(b.id, "u1"),
          svc.cancel(b.id, "u1"),
          svc.cancel(b.id, "u1"),
        ]);
        assert.equal(payments.refunds.length, 1);
        const map = await svc.seatMap("shw_1");
        assert.equal(map.find((s) => s.seatId === "A2")?.status, "AVAILABLE");
      }));

    test("10 users fight for the same seat through the full flow: one booking, one charge", () =>
      withService(async ({ svc, payments }) => {
        const attempts = await Promise.allSettled(
          Array.from({ length: 10 }, async (_, i) => {
            const hold = await svc.createHold({
              userId: `u${i}`,
              showId: "shw_1",
              seatIds: ["A8"],
            });
            return svc.checkout({
              userId: `u${i}`,
              holdId: hold.id,
              idempotencyKey: "k",
              paymentToken: "t",
            });
          }),
        );
        assert.equal(attempts.filter((a) => a.status === "fulfilled").length, 1);
        assert.equal(payments.charges.length, 1);
      }));
  });
}
