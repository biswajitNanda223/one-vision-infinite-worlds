import { AppError } from "@ovw/common";
import type { Pool } from "pg";
import type { Catalog, CatalogReader } from "../catalog.ts";
import type { Money, Movie, Screen, SeatCategory, Show, Theatre } from "../types.ts";

const SHOW_SELECT = `
  SELECT s.id, s.movie_id, s.screen_id, sc.theatre_id,
         floor(extract(epoch FROM s.starts_at) * 1000)::float8 AS starts_at_ms,
         (SELECT json_object_agg(p.category, p.amount) FROM show_prices p WHERE p.show_id = s.id) AS prices
    FROM shows s JOIN screens sc ON sc.id = s.screen_id`;

interface ShowRow {
  id: string;
  movie_id: string;
  screen_id: string;
  theatre_id: string;
  starts_at_ms: number;
  prices: Record<SeatCategory, number> | null;
}

const toShow = (r: ShowRow): Show => ({
  id: r.id,
  movieId: r.movie_id,
  screenId: r.screen_id,
  theatreId: r.theatre_id,
  startsAt: r.starts_at_ms,
  priceByCategory: (r.prices ?? {}) as Record<SeatCategory, Money>,
});

/** Catalog read model on Postgres. In production, front this with Redis (TTL 30-60 s). */
export class PgCatalog implements CatalogReader {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async getShow(id: string): Promise<Show> {
    const { rows } = await this.pool.query<ShowRow>(`${SHOW_SELECT} WHERE s.id = $1`, [
      id,
    ]);
    if (!rows[0]) throw new AppError("NOT_FOUND", `show ${id} not found`);
    return toShow(rows[0]);
  }

  async getScreen(id: string): Promise<Screen> {
    const screen = await this.pool.query<{
      id: string;
      theatre_id: string;
      name: string;
    }>("SELECT id, theatre_id, name FROM screens WHERE id = $1", [id]);
    const row = screen.rows[0];
    if (!row) throw new AppError("NOT_FOUND", `screen ${id} not found`);
    const seats = await this.pool.query<{
      seat_id: string;
      row_label: string;
      seat_no: number;
      category: SeatCategory;
    }>(
      "SELECT seat_id, row_label, seat_no, category FROM seats WHERE screen_id = $1 ORDER BY row_label, seat_no",
      [id],
    );
    return {
      id: row.id,
      theatreId: row.theatre_id,
      name: row.name,
      seats: seats.rows.map((s) => ({
        id: s.seat_id,
        row: s.row_label,
        number: s.seat_no,
        category: s.category,
      })),
    };
  }

  async getMovie(id: string): Promise<Movie> {
    const { rows } = await this.pool.query<{
      id: string;
      title: string;
      language: string;
      duration_min: number;
    }>("SELECT id, title, language, duration_min FROM movies WHERE id = $1", [id]);
    const r = rows[0];
    if (!r) throw new AppError("NOT_FOUND", `movie ${id} not found`);
    return {
      id: r.id,
      title: r.title,
      language: r.language,
      durationMin: r.duration_min,
    };
  }

  async getTheatre(id: string): Promise<Theatre> {
    const { rows } = await this.pool.query<{ id: string; city_id: string; name: string }>(
      "SELECT id, city_id, name FROM theatres WHERE id = $1",
      [id],
    );
    const r = rows[0];
    if (!r) throw new AppError("NOT_FOUND", `theatre ${id} not found`);
    return { id: r.id, city: r.city_id, name: r.name };
  }

  async listMovies(city: string, from: number): Promise<Movie[]> {
    const { rows } = await this.pool.query<{
      id: string;
      title: string;
      language: string;
      duration_min: number;
    }>(
      `SELECT DISTINCT m.id, m.title, m.language, m.duration_min
         FROM movies m
         JOIN shows s ON s.movie_id = m.id
         JOIN screens sc ON sc.id = s.screen_id
         JOIN theatres t ON t.id = sc.theatre_id
        WHERE t.city_id = $1 AND s.starts_at >= $2
        ORDER BY m.title`,
      [city, new Date(from)],
    );
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      language: r.language,
      durationMin: r.duration_min,
    }));
  }

  async listShows(city: string, movieId: string, from: number): Promise<Show[]> {
    const { rows } = await this.pool.query<ShowRow>(
      `${SHOW_SELECT} JOIN theatres t ON t.id = sc.theatre_id
        WHERE s.movie_id = $1 AND t.city_id = $2 AND s.starts_at >= $3
        ORDER BY s.starts_at`,
      [movieId, city, new Date(from)],
    );
    return rows.map(toShow);
  }
}

/** Idempotently load an in-memory catalog (demo data) into Postgres. */
export async function seedCatalog(pool: Pool, catalog: Catalog): Promise<void> {
  const snap = catalog.snapshot();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const t of snap.theatres) {
      await client.query(
        "INSERT INTO cities (id, name, tz) VALUES ($1, $1, 'Asia/Kolkata') ON CONFLICT DO NOTHING",
        [t.city],
      );
      await client.query(
        "INSERT INTO theatres (id, city_id, name) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
        [t.id, t.city, t.name],
      );
    }
    for (const m of snap.movies) {
      await client.query(
        "INSERT INTO movies (id, title, language, duration_min) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
        [m.id, m.title, m.language, m.durationMin],
      );
    }
    for (const sc of snap.screens) {
      await client.query(
        "INSERT INTO screens (id, theatre_id, name) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
        [sc.id, sc.theatreId, sc.name],
      );
      for (const seat of sc.seats) {
        await client.query(
          "INSERT INTO seats (screen_id, seat_id, row_label, seat_no, category) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING",
          [sc.id, seat.id, seat.row, seat.number, seat.category],
        );
      }
    }
    for (const sh of snap.shows) {
      const movie = snap.movies.find((m) => m.id === sh.movieId);
      const endsAt = sh.startsAt + (movie?.durationMin ?? 120) * 60_000;
      await client.query(
        "INSERT INTO shows (id, movie_id, screen_id, starts_at, ends_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING",
        [sh.id, sh.movieId, sh.screenId, new Date(sh.startsAt), new Date(endsAt)],
      );
      for (const [category, amount] of Object.entries(sh.priceByCategory)) {
        await client.query(
          "INSERT INTO show_prices (show_id, category, amount) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
          [sh.id, category, amount],
        );
      }
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
