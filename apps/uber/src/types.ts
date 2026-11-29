import type { LatLng } from "@ovw/geo";

export type Money = number; // integer minor units
export type VehicleType = "AUTO" | "MINI" | "SEDAN";

export type DriverStatus = "OFFLINE" | "AVAILABLE" | "OFFERED" | "ON_TRIP";

export interface Driver {
  id: string;
  name: string;
  vehicleType: VehicleType;
  status: DriverStatus;
  location: LatLng | null;
}

export type TripStatus =
  | "MATCHING"
  | "DRIVER_ASSIGNED"
  | "ARRIVED"
  | "IN_PROGRESS"
  | "COMPLETED"
  | "CANCELLED"
  | "NO_DRIVERS_FOUND";

export interface Quote {
  distanceKm: number;
  durationMin: number;
  surge: number; // multiplier locked at request time (upfront pricing)
  estimatedFare: Money;
}

export interface Offer {
  driverId: string;
  expiresAt: number;
}

export interface Trip {
  id: string;
  riderId: string;
  pickup: LatLng;
  dropoff: LatLng;
  vehicleType: VehicleType;
  status: TripStatus;
  driverId: string | null;
  quote: Quote;
  offer: Offer | null;
  declinedBy: string[];
  createdAt: number;
  startedAt: number | null;
  completedAt: number | null;
  /** Distance actually driven while IN_PROGRESS, from driver pings. */
  traveledKm: number;
  finalFare: Money | null;
  cancelReason: string | null;
}
