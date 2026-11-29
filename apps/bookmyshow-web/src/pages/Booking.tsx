import { useState } from "react";
import { useAsync } from "../hooks.ts";
import { explain } from "../lib/api.ts";
import type { Api, Booking } from "../lib/api.ts";
import { formatMoney } from "../lib/money.ts";
import { href } from "../lib/router.ts";
import { describeSeats } from "../lib/seats.ts";
import { formatShowTime } from "../lib/time.ts";
import { rememberedBookings } from "./Show.tsx";
import { Load } from "./ui.tsx";

export function BookingPage({ api, bookingId }: { api: Api; bookingId: string }) {
  const booking = useAsync(async () => {
    const b = await api.booking(bookingId);
    return { booking: b, details: await api.showDetails(b.showId) };
  }, `booking:${bookingId}`);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function cancel(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await api.cancel(bookingId);
      booking.reload();
    } catch (err) {
      setError(explain(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="page narrow">
      <Load state={booking}>
        {({ booking: b, details }) => (
          <article
            className={`ticket ${b.status === "CANCELLED" ? "cancelled" : ""}`}
            aria-label="Your ticket"
          >
            <output className={`badge ${b.status === "CONFIRMED" ? "ok" : "bad"}`}>
              {b.status === "CONFIRMED"
                ? "Booking confirmed"
                : "Booking cancelled · refund issued"}
            </output>
            <h1>{details.movie.title}</h1>
            <p>
              {details.theatre.name} · {details.screen.name}
            </p>
            <p>
              <time>{formatShowTime(details.show.startsAt)}</time>
            </p>
            <dl>
              <dt>Seats</dt>
              <dd>{describeSeats(b.seats.map((s) => s.seatId))}</dd>
              <dt>Amount paid</dt>
              <dd>{formatMoney(b.amount)}</dd>
              <dt>Booking ID</dt>
              <dd>
                <code>{b.id}</code>
              </dd>
            </dl>
            {error && (
              <p className="notice error" role="alert">
                {error}
              </p>
            )}
            {b.status === "CONFIRMED" && (
              <button onClick={cancel} disabled={busy}>
                {busy ? "Cancelling…" : "Cancel booking"}
              </button>
            )}
            <p>
              <a href={href.home()}>Book another movie</a>
            </p>
          </article>
        )}
      </Load>
    </section>
  );
}

export function BookingsPage({ api }: { api: Api }) {
  const ids = rememberedBookings();
  const list = useAsync(
    async () => {
      const results = await Promise.allSettled(ids.map((id) => api.booking(id)));
      return results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    },
    `bookings:${ids.join(",")}`,
  );
  return (
    <section className="page">
      <h1>My bookings</h1>
      <Load
        state={list}
        empty={(l) =>
          l.length === 0 ? (
            <p className="muted">
              No bookings yet. <a href={href.home()}>Find a movie</a>.
            </p>
          ) : null
        }
      >
        {(items: Booking[]) => (
          <ul className="shows">
            {items.map((b) => (
              <li key={b.id}>
                <a className="show-row" href={href.booking(b.id)}>
                  <span>
                    <strong>{describeSeats(b.seats.map((s) => s.seatId))}</strong>
                    <br />
                    <span className="muted">
                      <code>{b.id.slice(0, 12)}…</code>
                    </span>
                  </span>
                  <span>{formatMoney(b.amount)}</span>
                  <span className={`badge ${b.status === "CONFIRMED" ? "ok" : "bad"}`}>
                    {b.status === "CONFIRMED" ? "Confirmed" : "Cancelled"}
                  </span>
                </a>
              </li>
            ))}
          </ul>
        )}
      </Load>
    </section>
  );
}
