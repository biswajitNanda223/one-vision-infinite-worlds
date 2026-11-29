import type { SeatCategory, SeatDef, SeatStatus } from "./seats.ts";

export interface Movie {
  id: string;
  title: string;
  language: string;
  durationMin: number;
}

export interface Show {
  id: string;
  movieId: string;
  screenId: string;
  theatreId: string;
  startsAt: number;
  priceByCategory: Record<SeatCategory, number>;
}

export interface Theatre {
  id: string;
  city: string;
  name: string;
}

export interface ShowDetails {
  show: Show;
  movie: Movie;
  theatre: Theatre;
  screen: { id: string; name: string; seats: SeatDef[] };
}

export interface SeatView {
  seatId: string;
  status: SeatStatus;
}

export interface Hold {
  id: string;
  showId: string;
  seatIds: string[];
  expiresAt: number;
  amount: number;
}

export interface Booking {
  id: string;
  showId: string;
  seats: { seatId: string; price: number }[];
  amount: number;
  status: "CONFIRMED" | "CANCELLED";
  createdAt: number;
}

/** A failed API call. `code` is the server's stable machine-readable code (CONFLICT, EXPIRED, ...). */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export function createApi(fetchFn: FetchLike, userId: string, base = "/api") {
  async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
    const res = await fetchFn(`${base}${path}`, {
      ...init,
      headers: {
        "content-type": "application/json",
        "x-user-id": userId,
        ...init.headers,
      },
    });
    const text = await res.text();
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      throw new ApiError(
        res.status,
        "BAD_RESPONSE",
        "The server sent an unreadable response.",
      );
    }
    if (!res.ok) {
      const err = (body as { error?: { code?: string; message?: string } } | undefined)
        ?.error;
      throw new ApiError(
        res.status,
        err?.code ?? "UNKNOWN",
        err?.message ?? `Request failed (${res.status})`,
      );
    }
    return body as T;
  }

  return {
    movies: (city: string) => call<Movie[]>(`/cities/${encodeURIComponent(city)}/movies`),
    shows: (city: string, movieId: string) =>
      call<Show[]>(
        `/cities/${encodeURIComponent(city)}/movies/${encodeURIComponent(movieId)}/shows`,
      ),
    showDetails: (showId: string) =>
      call<ShowDetails>(`/shows/${encodeURIComponent(showId)}`),
    seatMap: (showId: string) =>
      call<SeatView[]>(`/shows/${encodeURIComponent(showId)}/seats`),
    hold: (showId: string, seatIds: string[]) =>
      call<Hold>("/holds", { method: "POST", body: JSON.stringify({ showId, seatIds }) }),
    release: (holdId: string) =>
      call<{ released: boolean }>(`/holds/${encodeURIComponent(holdId)}`, {
        method: "DELETE",
      }),
    pay: (holdId: string, paymentToken: string, idempotencyKey: string) =>
      call<Booking>("/bookings", {
        method: "POST",
        headers: { "idempotency-key": idempotencyKey },
        body: JSON.stringify({ holdId, paymentToken }),
      }),
    booking: (id: string) => call<Booking>(`/bookings/${encodeURIComponent(id)}`),
    cancel: (id: string) =>
      call<Booking>(`/bookings/${encodeURIComponent(id)}`, { method: "DELETE" }),
  };
}

export type Api = ReturnType<typeof createApi>;

/** A friendly sentence for the errors a user can actually cause or recover from. */
export function explain(err: unknown): string {
  if (err instanceof ApiError) {
    switch (err.code) {
      case "CONFLICT":
        return "Someone else just took one of those seats. The map has been refreshed.";
      case "EXPIRED":
        return "Your hold expired and the seats were released. Please pick seats again.";
      case "PAYMENT_FAILED":
        return "The payment was declined. Your seats were released, nothing was charged.";
      case "NOT_FOUND":
        return "We couldn't find that.";
      case "INVALID":
        return err.message;
      default:
        return "Something went wrong on our side. Please try again.";
    }
  }
  return "Can't reach the server. Check your connection and try again.";
}
