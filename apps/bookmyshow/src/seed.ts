import { Catalog } from "./catalog.ts";
import type { Seat, SeatCategory } from "./types.ts";

/** A small demo multiplex: 5 rows x 8 seats, price tiers by row. */
export function buildDemoCatalog(startsAt: number): Catalog {
  const catalog = new Catalog();
  catalog.addMovie({
    id: "mov_1",
    title: "Interstellar",
    language: "EN",
    durationMin: 169,
  });
  catalog.addTheatre({ id: "thr_1", city: "bengaluru", name: "PVR Orion" });
  const tier: Record<string, SeatCategory> = {
    A: "RECLINER",
    B: "PREMIUM",
    C: "PREMIUM",
    D: "EXECUTIVE",
    E: "NORMAL",
  };
  const seats: Seat[] = [];
  for (const row of Object.keys(tier)) {
    for (let number = 1; number <= 8; number++) {
      seats.push({
        id: `${row}${number}`,
        row,
        number,
        category: tier[row] as SeatCategory,
      });
    }
  }
  catalog.addScreen({ id: "scr_1", theatreId: "thr_1", name: "Audi 1", seats });
  catalog.addShow({
    id: "shw_1",
    movieId: "mov_1",
    screenId: "scr_1",
    theatreId: "thr_1",
    startsAt,
    priceByCategory: {
      RECLINER: 90_000,
      PREMIUM: 45_000,
      EXECUTIVE: 30_000,
      NORMAL: 20_000,
    },
  });
  return catalog;
}
