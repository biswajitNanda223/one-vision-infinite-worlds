import { useAsync } from "../hooks.ts";
import type { Api } from "../lib/api.ts";
import { formatMoney } from "../lib/money.ts";
import { href } from "../lib/router.ts";
import { formatShowTime } from "../lib/time.ts";
import { Load } from "./ui.tsx";

export function MoviePage({
  api,
  city,
  movieId,
}: {
  api: Api;
  city: string;
  movieId: string;
}) {
  const shows = useAsync(async () => {
    const list = await api.shows(city, movieId);
    // Theatre names and layouts live on the show-details endpoint.
    return Promise.all(
      list.map(async (s) => ({ show: s, details: await api.showDetails(s.id) })),
    );
  }, `shows:${city}:${movieId}`);
  return (
    <section className="page">
      <p>
        <a href={href.home()}>← All movies</a>
      </p>
      <Load
        state={shows}
        empty={(l) =>
          l.length === 0 ? <p className="muted">No upcoming shows in this city.</p> : null
        }
      >
        {(list) => {
          const movie = list[0]!.details.movie;
          return (
            <>
              <h1>{movie.title}</h1>
              <p className="muted">
                {movie.language} · {movie.durationMin} min
              </p>
              <h2>Choose a show</h2>
              <ul className="shows">
                {list.map(({ show, details }) => {
                  const from = Math.min(...Object.values(show.priceByCategory));
                  return (
                    <li key={show.id}>
                      <a className="show-row" href={href.show(show.id)}>
                        <span>
                          <strong>{details.theatre.name}</strong>
                          <br />
                          <span className="muted">{details.screen.name}</span>
                        </span>
                        <time dateTime={new Date(show.startsAt).toISOString()}>
                          {formatShowTime(show.startsAt)}
                        </time>
                        <span className="muted">from {formatMoney(from)}</span>
                      </a>
                    </li>
                  );
                })}
              </ul>
            </>
          );
        }}
      </Load>
    </section>
  );
}
