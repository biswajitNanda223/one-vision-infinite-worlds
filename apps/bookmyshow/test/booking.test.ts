import assert from "node:assert/strict";
import { test } from "node:test";
import { ManualClock } from "@ovw/common";
import { BookingService } from "../src/booking-service.ts";
import { InMemorySeatInventory } from "../src/inventory.ts";
import { FakePaymentGateway } from "../src/payments.ts";
import { buildDemoCatalog } from "../src/seed.ts";

const DAY = 24 * 3600_000;

async function setup() {
  const clock = new ManualClock(1_000_000);
  const catalog = buildDemoCatalog(clock.now() + DAY);
  const inventory = new InMemorySeatInventory(clock);
  const payments = new FakePaymentGateway();
  const svc = new BookingService({ catalog, inventory, payments, clock });
  await svc.openShow("shw_1");
  return { clock, svc, payments, inventory };
}

test("happy path: hold -> pay -> confirmed booking, priced by seat category", async () => {
  const { svc, payments } = await setup();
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
  assert.equal(payments.charges.length, 1);
  const map = await svc.seatMap("shw_1");
  assert.equal(map.find((s) => s.seatId === "A1")?.status, "BOOKED");
});

test("retrying checkout with the same idempotency key charges exactly once", async () => {
  const { svc, payments } = await setup();
  const hold = await svc.createHold({ userId: "u1", showId: "shw_1", seatIds: ["B1"] });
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
});

test("same idempotency key for a different hold is rejected", async () => {
  const { svc } = await setup();
  const h1 = await svc.createHold({ userId: "u1", showId: "shw_1", seatIds: ["B1"] });
  const h2 = await svc.createHold({ userId: "u1", showId: "shw_1", seatIds: ["B2"] });
  await svc.checkout({
    userId: "u1",
    holdId: h1.id,
    idempotencyKey: "k",
    paymentToken: "t",
  });
  await assert.rejects(
    svc.checkout({ userId: "u1", holdId: h2.id, idempotencyKey: "k", paymentToken: "t" }),
    { code: "INVALID" },
  );
});

test("declined payment releases the seats for other buyers", async () => {
  const { svc } = await setup();
  const hold = await svc.createHold({ userId: "u1", showId: "shw_1", seatIds: ["C1"] });
  await assert.rejects(
    svc.checkout({
      userId: "u1",
      holdId: hold.id,
      idempotencyKey: "k1",
      paymentToken: "tok_decline",
    }),
    { code: "PAYMENT_FAILED" },
  );
  const again = await svc.createHold({ userId: "u2", showId: "shw_1", seatIds: ["C1"] });
  assert.equal(again.userId, "u2");
});

test("paying after the hold expired fails and nothing is charged", async () => {
  const { svc, clock, payments } = await setup();
  const hold = await svc.createHold({ userId: "u1", showId: "shw_1", seatIds: ["D1"] });
  clock.advance(5 * 60_000 + 1);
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
});

test("only 6 seats per booking; cannot hold a started show", async () => {
  const { svc, clock } = await setup();
  await assert.rejects(
    svc.createHold({
      userId: "u1",
      showId: "shw_1",
      seatIds: ["A1", "A2", "A3", "A4", "A5", "A6", "A7"],
    }),
    { code: "INVALID" },
  );
  clock.advance(DAY + 1);
  await assert.rejects(
    svc.createHold({ userId: "u1", showId: "shw_1", seatIds: ["A1"] }),
    { code: "INVALID" },
  );
});

test("cancel refunds, frees seats, is idempotent, and is owner-only", async () => {
  const { svc, payments } = await setup();
  const hold = await svc.createHold({ userId: "u1", showId: "shw_1", seatIds: ["A2"] });
  const b = await svc.checkout({
    userId: "u1",
    holdId: hold.id,
    idempotencyKey: "k1",
    paymentToken: "t",
  });
  await assert.rejects(svc.cancel(b.id, "u2"), { code: "FORBIDDEN" });
  await svc.cancel(b.id, "u1");
  await svc.cancel(b.id, "u1");
  assert.equal(payments.refunds.length, 1);
  const map = await svc.seatMap("shw_1");
  assert.equal(map.find((s) => s.seatId === "A2")?.status, "AVAILABLE");
});

test("10 users fight for the same seat through the full flow: one booking, one charge", async () => {
  const { svc, payments } = await setup();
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
});
