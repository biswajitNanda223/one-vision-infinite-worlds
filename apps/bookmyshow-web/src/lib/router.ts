export type Route =
  | { name: "home" }
  | { name: "movie"; movieId: string }
  | { name: "show"; showId: string }
  | { name: "booking"; bookingId: string }
  | { name: "bookings" }
  | { name: "notfound" };

/** Hash routes: `#/movie/mov_1`. Pure so it can be tested without a browser. */
export function parseRoute(hash: string): Route {
  const parts = hash
    .replace(/^#\/?/, "")
    .split("/")
    .filter(Boolean)
    .map(decodeURIComponent);
  const [a, b] = parts;
  if (parts.length === 0) return { name: "home" };
  if (a === "movie" && b && parts.length === 2) return { name: "movie", movieId: b };
  if (a === "show" && b && parts.length === 2) return { name: "show", showId: b };
  if (a === "booking" && b && parts.length === 2)
    return { name: "booking", bookingId: b };
  if (a === "bookings" && parts.length === 1) return { name: "bookings" };
  return { name: "notfound" };
}

export const href = {
  home: () => "#/",
  movie: (id: string) => `#/movie/${encodeURIComponent(id)}`,
  show: (id: string) => `#/show/${encodeURIComponent(id)}`,
  booking: (id: string) => `#/booking/${encodeURIComponent(id)}`,
  bookings: () => "#/bookings",
};
