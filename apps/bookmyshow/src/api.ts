import { Router, requireHeader, requireString, requireStringArray } from "@ovw/http";
import type { RequestContext } from "@ovw/http";
import type { BookingService } from "./booking-service.ts";
import type { Catalog } from "./catalog.ts";
import type { Clock } from "@ovw/common";

/** `x-user-id` stands in for a verified JWT; auth is out of scope for this reference. */
const userOf = (ctx: RequestContext): string => requireHeader(ctx, "x-user-id");

export function buildRouter(deps: {
  catalog: Catalog;
  bookings: BookingService;
  clock: Clock;
}): Router {
  const { catalog, bookings, clock } = deps;
  return (
    new Router()
      .get("/health", () => ({ body: { ok: true } }))
      // Browse: city + movie -> upcoming shows
      .get("/cities/:city/movies/:movieId/shows", (c) => ({
        body: catalog.listShows(
          c.params["city"] as string,
          c.params["movieId"] as string,
          clock.now(),
        ),
      }))
      // Seat map for a show (the read-heavy endpoint)
      .get("/shows/:showId/seats", async (c) => ({
        body: await bookings.seatMap(c.params["showId"] as string),
      }))
      // Step 1: lock seats
      .post("/holds", async (c) => {
        const hold = await bookings.createHold({
          userId: userOf(c),
          showId: requireString(c.body, "showId"),
          seatIds: requireStringArray(c.body, "seatIds"),
        });
        return { status: 201, body: hold };
      })
      // Step 2: pay (idempotent via Idempotency-Key)
      .post("/bookings", async (c) => {
        const booking = await bookings.checkout({
          userId: userOf(c),
          holdId: requireString(c.body, "holdId"),
          paymentToken: requireString(c.body, "paymentToken"),
          idempotencyKey: requireHeader(c, "idempotency-key"),
        });
        return { status: 201, body: booking };
      })
      .get("/bookings/:id", (c) => ({
        body: bookings.getBooking(c.params["id"] as string, userOf(c)),
      }))
      .delete("/bookings/:id", async (c) => ({
        body: await bookings.cancel(c.params["id"] as string, userOf(c)),
      }))
  );
}
