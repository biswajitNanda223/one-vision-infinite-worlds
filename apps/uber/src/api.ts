import { AppError } from "@ovw/common";
import type { LatLng } from "@ovw/geo";
import { Router, requireHeader, requireNumber, requireString } from "@ovw/http";
import type { RequestContext } from "@ovw/http";
import type { RideService } from "./ride-service.ts";
import type { VehicleType } from "./types.ts";

const VEHICLES: readonly string[] = ["AUTO", "MINI", "SEDAN"];

const latLng = (body: unknown, key: string): LatLng => {
  const v = (body as Record<string, unknown> | undefined)?.[key];
  const lat = requireNumber(v, "lat");
  const lng = requireNumber(v, "lng");
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180)
    throw new AppError("INVALID", `${key} out of range`);
  return { lat, lng };
};

const vehicleOf = (body: unknown): VehicleType => {
  const v = requireString(body, "vehicleType");
  if (!VEHICLES.includes(v))
    throw new AppError("INVALID", "vehicleType must be AUTO, MINI or SEDAN");
  return v as VehicleType;
};

const rider = (c: RequestContext): string => requireHeader(c, "x-rider-id");
const driver = (c: RequestContext): string => requireHeader(c, "x-driver-id");
const tripId = (c: RequestContext): string => c.params["tripId"] as string;

export function buildRouter(
  rides: RideService,
  opts: { ready?: () => Promise<void> } = {},
): Router {
  return (
    new Router()
      .get("/health", () => ({ body: { ok: true } }))
      .get("/ready", async () => {
        try {
          await opts.ready?.();
          return { body: { ready: true } };
        } catch {
          return { status: 503, body: { ready: false } };
        }
      })
      // --- driver app ---
      .post("/drivers", (c) => ({
        status: 201,
        body: rides.registerDriver({
          id: requireString(c.body, "id"),
          name: requireString(c.body, "name"),
          vehicleType: vehicleOf(c.body),
        }),
      }))
      .post("/drivers/:id/online", async (c) => ({
        body: await rides.goOnline(c.params["id"] as string, latLng(c.body, "location")),
      }))
      .post("/drivers/:id/offline", async (c) => ({
        body: await rides.goOffline(c.params["id"] as string),
      }))
      .post("/drivers/:id/location", async (c) => {
        await rides.updateLocation(c.params["id"] as string, latLng(c.body, "location"));
        return { body: { ok: true } };
      })
      // --- rider app ---
      .post("/quotes", async (c) => ({
        body: await rides.quote(
          latLng(c.body, "pickup"),
          latLng(c.body, "dropoff"),
          vehicleOf(c.body),
        ),
      }))
      .post("/trips", async (c) => ({
        status: 201,
        body: await rides.requestTrip({
          riderId: rider(c),
          pickup: latLng(c.body, "pickup"),
          dropoff: latLng(c.body, "dropoff"),
          vehicleType: vehicleOf(c.body),
        }),
      }))
      .get("/trips/:tripId", (c) => ({ body: rides.view(tripId(c)) }))
      .post("/trips/:tripId/cancel", async (c) => ({
        body: await rides.cancel(tripId(c), { riderId: rider(c) }, "rider_cancelled"),
      }))
      // --- driver actions on a trip ---
      .post("/trips/:tripId/accept", (c) => ({
        body: rides.acceptOffer(driver(c), tripId(c)),
      }))
      .post("/trips/:tripId/decline", async (c) => ({
        body: await rides.declineOffer(driver(c), tripId(c)),
      }))
      .post("/trips/:tripId/arrive", (c) => ({
        body: rides.arrive(driver(c), tripId(c)),
      }))
      .post("/trips/:tripId/start", (c) => ({ body: rides.start(driver(c), tripId(c)) }))
      .post("/trips/:tripId/complete", async (c) => ({
        body: await rides.complete(driver(c), tripId(c)),
      }))
  );
}
