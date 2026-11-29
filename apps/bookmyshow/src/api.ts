import type { Clock } from "@ovw/common";
import { Router, requireHeader, requireString, requireStringArray } from "@ovw/http";
import type { RequestContext } from "@ovw/http";
import type { BookingService } from "./booking-service.ts";
import type { CatalogReader } from "./catalog.ts";

/** `x-user-id` stands in for a verified JWT; auth is out of scope for this reference. */
const userOf = (ctx: RequestContext): string => requireHeader(ctx, "x-user-id");

export function buildRouter(deps: {
  catalog: CatalogReader;
  bookings: BookingService;
  clock: Clock;
  /** Readiness probe: should reject if a dependency (DB/Redis) is unreachable. */
  ready?: () => Promise<void>;
}): Router {
  const { catalog, bookings, clock, ready } = deps;
  return (
    new Router()
      .get("/health", () => ({ body: { ok: true } }))
      // Readiness: 503 until dependencies answer, so load balancers stop routing to a sick pod.
      .get("/ready", async () => {
        try {
          await ready?.();
          return { body: { ready: true } };
        } catch {
          return { status: 503, body: { ready: false } };
        }
      })
      // Home page: movies showing in a city
      .get("/cities/:city/movies", async (c) => ({
        body: await catalog.listMovies(c.params["city"] as string, clock.now()),
      }))
      // Browse: city + movie -> upcoming shows
      .get("/cities/:city/movies/:movieId/shows", async (c) => ({
        body: await catalog.listShows(
          c.params["city"] as string,
          c.params["movieId"] as string,
          clock.now(),
        ),
      }))
      // Everything the seat-selection page needs to DRAW the show: movie, theatre, layout, prices
      .get("/shows/:showId", async (c) => {
        const show = await catalog.getShow(c.params["showId"] as string);
        const [movie, theatre, screen] = await Promise.all([
          catalog.getMovie(show.movieId),
          catalog.getTheatre(show.theatreId),
          catalog.getScreen(show.screenId),
        ]);
        return { body: { show, movie, theatre, screen } };
      })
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
      // Give seats back early (idempotent; only the holder may)
      .delete("/holds/:id", async (c) => {
        await bookings.releaseHold(userOf(c), c.params["id"] as string);
        return { body: { released: true } };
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
      .get("/bookings/:id", async (c) => ({
        body: await bookings.getBooking(c.params["id"] as string, userOf(c)),
      }))
      .delete("/bookings/:id", async (c) => ({
        body: await bookings.cancel(c.params["id"] as string, userOf(c)),
      }))
  );
}
