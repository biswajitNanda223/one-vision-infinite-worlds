import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { systemClock } from "@ovw/common";
import { createJsonServer } from "@ovw/http";
import { buildRouter } from "../src/api.ts";
import { DriverLocationIndex } from "../src/location-index.ts";
import { RecordingNotifier } from "../src/notifier.ts";
import { SurgeTracker } from "../src/pricing.ts";
import { RideService } from "../src/ride-service.ts";
import { DROPOFF as dropoff, PICKUP as pickup } from "./support.ts";

test("HTTP end-to-end ride: register -> online -> request -> accept -> arrive -> start -> complete", async () => {
  const index = new DriverLocationIndex();
  const rides = new RideService({
    clock: systemClock,
    index,
    surge: new SurgeTracker({ clock: systemClock, index }),
    notifier: new RecordingNotifier(),
  });
  const server = createJsonServer(buildRouter(rides));
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(base + path, {
      method: "POST",
      body: JSON.stringify(body ?? {}),
      headers: { "content-type": "application/json", ...headers },
    });
  try {
    assert.equal((await fetch(`${base}/ready`)).status, 200);
    assert.equal(
      (await post("/drivers", { id: "d1", name: "Asha", vehicleType: "MINI" })).status,
      201,
    );
    assert.equal(
      (await post("/drivers/d1/online", { location: { lat: 12.98, lng: 77.6065 } }))
        .status,
      200,
    );

    const req = await post(
      "/trips",
      { pickup, dropoff, vehicleType: "MINI" },
      { "x-rider-id": "r1" },
    );
    assert.equal(req.status, 201);
    const trip = (await req.json()) as { id: string; offer: { driverId: string } };
    assert.equal(trip.offer.driverId, "d1");

    const d = { "x-driver-id": "d1" };
    for (const step of ["accept", "arrive", "start", "complete"]) {
      assert.equal((await post(`/trips/${trip.id}/${step}`, {}, d)).status, 200, step);
    }
    const view = (await (await fetch(`${base}/trips/${trip.id}`)).json()) as {
      trip: { status: string; finalFare: number };
    };
    assert.equal(view.trip.status, "COMPLETED");
    assert.ok(view.trip.finalFare > 0);

    // out-of-order action -> 409, bad input -> 400
    assert.equal((await post(`/trips/${trip.id}/start`, {}, d)).status, 409);
    assert.equal(
      (
        await post("/quotes", {
          pickup: { lat: 999, lng: 0 },
          dropoff,
          vehicleType: "MINI",
        })
      ).status,
      400,
    );
  } finally {
    server.close();
  }
});
