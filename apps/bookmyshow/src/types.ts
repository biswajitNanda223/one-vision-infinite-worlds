/** Money is always integer minor units (paise/cents). Never floats. */
export type Money = number;

export type SeatCategory = "RECLINER" | "PREMIUM" | "EXECUTIVE" | "NORMAL";

export interface Seat {
  id: string; // "A1"
  row: string;
  number: number;
  category: SeatCategory;
}

export interface Movie {
  id: string;
  title: string;
  language: string;
  durationMin: number;
}

export interface Screen {
  id: string;
  theatreId: string;
  name: string;
  seats: Seat[];
}

export interface Theatre {
  id: string;
  city: string;
  name: string;
}

export interface Show {
  id: string;
  movieId: string;
  screenId: string;
  theatreId: string;
  startsAt: number; // epoch ms
  priceByCategory: Record<SeatCategory, Money>;
}

export type SeatState =
  | { status: "AVAILABLE" }
  | { status: "HELD"; holdId: string; userId: string; expiresAt: number }
  | { status: "BOOKED"; bookingId: string };

export type HoldStatus = "ACTIVE" | "PAYING" | "CONFIRMED" | "RELEASED" | "EXPIRED";

export interface Hold {
  id: string;
  showId: string;
  userId: string;
  seatIds: string[];
  expiresAt: number;
  status: HoldStatus;
}

export type BookingStatus = "CONFIRMED" | "CANCELLED";

export interface Booking {
  id: string;
  userId: string;
  showId: string;
  seatIds: string[];
  amount: Money;
  status: BookingStatus;
  paymentRef: string;
  createdAt: number;
}
