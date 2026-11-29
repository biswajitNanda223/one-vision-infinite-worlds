import { AppError } from "@ovw/common";
import type { Movie, Screen, Show, Theatre } from "./types.ts";

/** Read side of the catalog. Async because production implementations hit a DB/cache. */
export interface CatalogReader {
  getShow(id: string): Promise<Show>;
  getScreen(id: string): Promise<Screen>;
  getMovie(id: string): Promise<Movie>;
  getTheatre(id: string): Promise<Theatre>;
  /** Movies with at least one upcoming show in `city`: the home page. */
  listMovies(city: string, from: number): Promise<Movie[]>;
  /** Shows in a city for a movie, soonest first: the "browse" read path. */
  listShows(city: string, movieId: string, from: number): Promise<Show[]>;
}

export interface CatalogSnapshot {
  movies: Movie[];
  theatres: Theatre[];
  screens: Screen[];
  shows: Show[];
}

/** In-memory catalog: used for tests, demos, and as the source for seeding Postgres. */
export class Catalog implements CatalogReader {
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

  async getShow(id: string): Promise<Show> {
    const show = this.shows.get(id);
    if (!show) throw new AppError("NOT_FOUND", `show ${id} not found`);
    return show;
  }

  async getScreen(id: string): Promise<Screen> {
    const screen = this.screens.get(id);
    if (!screen) throw new AppError("NOT_FOUND", `screen ${id} not found`);
    return screen;
  }

  async getMovie(id: string): Promise<Movie> {
    const movie = this.movies.get(id);
    if (!movie) throw new AppError("NOT_FOUND", `movie ${id} not found`);
    return movie;
  }

  async getTheatre(id: string): Promise<Theatre> {
    const theatre = this.theatres.get(id);
    if (!theatre) throw new AppError("NOT_FOUND", `theatre ${id} not found`);
    return theatre;
  }

  async listMovies(city: string, from: number): Promise<Movie[]> {
    const ids = new Set(
      [...this.shows.values()]
        .filter(
          (s) => s.startsAt >= from && this.theatres.get(s.theatreId)?.city === city,
        )
        .map((s) => s.movieId),
    );
    return [...ids]
      .map((id) => this.movies.get(id)!)
      .sort((a, b) => a.title.localeCompare(b.title));
  }

  async listShows(city: string, movieId: string, from: number): Promise<Show[]> {
    return [...this.shows.values()]
      .filter((s) => s.movieId === movieId && s.startsAt >= from)
      .filter((s) => this.theatres.get(s.theatreId)?.city === city)
      .sort((a, b) => a.startsAt - b.startsAt);
  }

  snapshot(): CatalogSnapshot {
    return {
      movies: [...this.movies.values()],
      theatres: [...this.theatres.values()],
      screens: [...this.screens.values()],
      shows: [...this.shows.values()],
    };
  }
}
