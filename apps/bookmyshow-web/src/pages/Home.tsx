import { CITIES } from "../App.tsx";
import { useAsync } from "../hooks.ts";
import type { Api } from "../lib/api.ts";
import { href } from "../lib/router.ts";
import { formatRuntime } from "../lib/time.ts";
import { Load, Poster } from "./ui.tsx";

export function HomePage({ api, city }: { api: Api; city: string }) {
  const movies = useAsync(() => api.movies(city), `movies:${city}`);
  const label = CITIES.find((c) => c.id === city)?.label ?? city;
  return (
    <section className="page">
      <h1>Now showing in {label}</h1>
      <Load
        state={movies}
        empty={(m) =>
          m.length === 0 ? (
            <p className="muted">
              No movies are showing in {label} right now. Try another city.
            </p>
          ) : null
        }
      >
        {(list) => (
          <ul className="grid">
            {list.map((m) => (
              <li key={m.id}>
                <a className="card" href={href.movie(m.id)}>
                  <Poster title={m.title} />
                  <h2>{m.title}</h2>
                  <p className="muted">
                    {m.language} · {formatRuntime(m.durationMin)}
                  </p>
                </a>
              </li>
            ))}
          </ul>
        )}
      </Load>
    </section>
  );
}
