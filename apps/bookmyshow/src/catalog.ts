import { AppError } from "@ovw/common";
import type { Movie, Screen, Show, Theatre } from "./types.ts";

/**
 * Read-mostly reference data. In production this is Postgres + a CDN/Redis
 * cache in front (see docs). Here it is an in-memory repository.
 */
export class Catalog {
  private readonly movies = new Map<string, Movie>();
  private readonly theatres = new Map<string, Theatre>();
  private readonly screens = new Map<string, Screen>();
  private readonly shows = new Map<string, Show>();

  addMovie(m: Movie): void {
    this.movies.set(m.id, m);
  }
  addTheatre(t: Theatre): void {
    this.theatres.set(t.id, t);
  }
  addScreen(s: Screen): void {
    this.screens.set(s.id, s);
  }
  addShow(s: Show): void {
    this.shows.set(s.id, s);
  }

  getShow(id: string): Show {
    const show = this.shows.get(id);
    if (!show) throw new AppError("NOT_FOUND", `show ${id} not found`);
    return show;
  }

  getScreen(id: string): Screen {
    const screen = this.screens.get(id);
    if (!screen) throw new AppError("NOT_FOUND", `screen ${id} not found`);
    return screen;
  }

  /** Shows in a city for a movie, soonest first — the "browse" read path. */
  listShows(city: string, movieId: string, from: number): Show[] {
    return [...this.shows.values()]
      .filter((s) => s.movieId === movieId && s.startsAt >= from)
      .filter((s) => this.theatres.get(s.theatreId)?.city === city)
      .sort((a, b) => a.startsAt - b.startsAt);
  }

  getMovie(id: string): Movie {
    const movie = this.movies.get(id);
    if (!movie) throw new AppError("NOT_FOUND", `movie ${id} not found`);
    return movie;
  }
}
