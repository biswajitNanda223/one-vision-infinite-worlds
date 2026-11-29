import { AppError } from "@ovw/common";
import type { TripStatus } from "./types.ts";

/**
 * The trip lifecycle as an explicit table. Every status change goes through
 * `assertTransition`, so illegal jumps (e.g. COMPLETED -> IN_PROGRESS) are impossible.
 *
 *   MATCHING -> DRIVER_ASSIGNED -> ARRIVED -> IN_PROGRESS -> COMPLETED
 *       |             |              |
 *       +-> NO_DRIVERS_FOUND         +-> CANCELLED  (cancel allowed until IN_PROGRESS)
 */
const ALLOWED: Record<TripStatus, readonly TripStatus[]> = {
  MATCHING: ["DRIVER_ASSIGNED", "NO_DRIVERS_FOUND", "CANCELLED"],
  DRIVER_ASSIGNED: ["ARRIVED", "CANCELLED"],
  ARRIVED: ["IN_PROGRESS", "CANCELLED"],
  IN_PROGRESS: ["COMPLETED"],
  COMPLETED: [],
  CANCELLED: [],
  NO_DRIVERS_FOUND: [],
};

export function canTransition(from: TripStatus, to: TripStatus): boolean {
  return ALLOWED[from].includes(to);
}

export function assertTransition(from: TripStatus, to: TripStatus): void {
  if (!canTransition(from, to)) {
    throw new AppError("CONFLICT", `illegal trip transition ${from} -> ${to}`);
  }
}

export const ACTIVE_STATUSES: readonly TripStatus[] = [
  "MATCHING",
  "DRIVER_ASSIGNED",
  "ARRIVED",
  "IN_PROGRESS",
];
