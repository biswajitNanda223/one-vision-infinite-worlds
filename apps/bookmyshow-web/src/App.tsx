import { useMemo } from "react";
import { useHashRoute, useStored } from "./hooks.ts";
import { createApi } from "./lib/api.ts";
import { userIdFor } from "./lib/identity.ts";
import { href, parseRoute } from "./lib/router.ts";
import { BookingPage, BookingsPage } from "./pages/Booking.tsx";
import { HomePage } from "./pages/Home.tsx";
import { MoviePage } from "./pages/Movie.tsx";
import { ShowPage } from "./pages/Show.tsx";
import { SignIn } from "./pages/SignIn.tsx";

export const CITIES = [
  { id: "bengaluru", label: "Bengaluru" },
  { id: "mumbai", label: "Mumbai" },
  { id: "delhi", label: "Delhi" },
];

export function App() {
  const [name, setName] = useStored("showtime.name", "");
  const [city, setCity] = useStored("showtime.city", "bengaluru");
  const hash = useHashRoute();
  const route = parseRoute(hash);
  const userId = userIdFor(name);
  const api = useMemo(() => createApi((url, init) => fetch(url, init), userId), [userId]);

  return (
    <>
      <a className="skip" href="#main">
        Skip to content
      </a>
      <header className="top">
        <a className="brand" href={href.home()} aria-label="ShowTime home">
          <span className="logo" aria-hidden="true">
            ▣
          </span>{" "}
          ShowTime
        </a>
        <nav className="nav" aria-label="Main">
          <label className="city">
            <span className="sr">City</span>
            <select
              value={city}
              onChange={(e) => setCity(e.target.value)}
              aria-label="City"
            >
              {CITIES.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
          {userId && <a href={href.bookings()}>My bookings</a>}
          {userId ? (
            <button className="link" onClick={() => setName("")} title="Sign out">
              {name} · sign out
            </button>
          ) : null}
        </nav>
      </header>
      <main id="main">
        {!userId ? (
          <SignIn onSignIn={setName} />
        ) : route.name === "home" ? (
          <HomePage api={api} city={city} />
        ) : route.name === "movie" ? (
          <MoviePage api={api} city={city} movieId={route.movieId} />
        ) : route.name === "show" ? (
          <ShowPage api={api} showId={route.showId} />
        ) : route.name === "booking" ? (
          <BookingPage api={api} bookingId={route.bookingId} />
        ) : route.name === "bookings" ? (
          <BookingsPage api={api} />
        ) : (
          <section className="page">
            <h1>Page not found</h1>
            <p>
              <a href={href.home()}>Back to movies</a>
            </p>
          </section>
        )}
      </main>
    </>
  );
}
