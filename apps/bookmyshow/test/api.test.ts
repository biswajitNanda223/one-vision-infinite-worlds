import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { systemClock } from "@ovw/common";
import { createJsonServer } from "@ovw/http";
import { buildRouter } from "../src/api.ts";
import { BookingService } from "../src/booking-service.ts";
import { InMemorySeatInventory } from "../src/inventory.ts";
import { FakePaymentGateway } from "../src/payments.ts";
import { buildDemoCatalog } from "../src/seed.ts";

test("HTTP end-to-end: browse -> seat map -> hold -> pay -> conflict for next buyer", async () => {
  const clock = systemClock;
  const catalog = buildDemoCatalog(clock.now() + 3600_000);
  const inventory = new InMemorySeatInventory(clock);
  const bookings = new BookingService({
    catalog,
    inventory,
    payments: new FakePaymentGateway(),
    clock,
  });
  await bookings.openShow("shw_1");
  const server = createJsonServer(buildRouter({ catalog, bookings, clock }));
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path: string, user: string, init: RequestInit = {}) =>
    fetch(base + path, {
      ...init,
      headers: { "x-user-id": user, "content-type": "application/json", ...init.headers },
    });
  try {
    assert.equal((await call("/ready", "u1")).status, 200);
    const shows = (await (
      await call("/cities/bengaluru/movies/mov_1/shows", "u1")
    ).json()) as {
      id: string;
    }[];
    assert.equal(shows[0]?.id, "shw_1");

    const hold = await call("/holds", "u1", {
      method: "POST",
      body: JSON.stringify({ showId: "shw_1", seatIds: ["A1"] }),
    });
    assert.equal(hold.status, 201);
    const { id: holdId } = (await hold.json()) as { id: string };

    const rival = await call("/holds", "u2", {
      method: "POST",
      body: JSON.stringify({ showId: "shw_1", seatIds: ["A1"] }),
    });
    assert.equal(rival.status, 409);

    const paid = await call("/bookings", "u1", {
      method: "POST",
      headers: { "idempotency-key": "abc" },
      body: JSON.stringify({ holdId, paymentToken: "tok_ok" }),
    });
    assert.equal(paid.status, 201);

    const missingKey = await call("/bookings", "u1", {
      method: "POST",
      body: JSON.stringify({ holdId, paymentToken: "t" }),
    });
    assert.equal(missingKey.status, 400);

    const seats = (await (await call("/shows/shw_1/seats", "u1")).json()) as {
      seatId: string;
      status: string;
    }[];
    assert.equal(seats.find((s) => s.seatId === "A1")?.status, "BOOKED");
  } finally {
    server.close();
  }
});
