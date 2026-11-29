export type SeatCategory = "RECLINER" | "PREMIUM" | "EXECUTIVE" | "NORMAL";
export type SeatStatus = "AVAILABLE" | "HELD" | "BOOKED";

export interface SeatDef {
  id: string;
  row: string;
  number: number;
  category: SeatCategory;
}

export const MAX_SEATS = 6;

export const CATEGORY_LABEL: Record<SeatCategory, string> = {
  RECLINER: "Recliner",
  PREMIUM: "Premium",
  EXECUTIVE: "Executive",
  NORMAL: "Classic",
};

export interface SeatRow {
  row: string;
  seats: SeatDef[];
  category: SeatCategory;
}

/** Rows in screen order (front first), seats left to right. */
export function groupByRow(seats: SeatDef[]): SeatRow[] {
  const rows = new Map<string, SeatDef[]>();
  for (const s of seats) rows.set(s.row, [...(rows.get(s.row) ?? []), s]);
  return [...rows.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([row, list]) => {
      const sorted = [...list].sort((a, b) => a.number - b.number);
      return { row, seats: sorted, category: sorted[0]!.category };
    });
}

export type SelectionAction =
  | { type: "toggle"; seat: string; status: SeatStatus | undefined }
  | { type: "clear" }
  | { type: "prune"; available: ReadonlySet<string> };

export interface Selection {
  seats: string[];
  /** Set when the last action was refused, so the UI can say why. */
  notice: string | null;
}

export const emptySelection: Selection = { seats: [], notice: null };

/** Pure reducer: unit-tested, and the single place the "max 6, only available" rule lives. */
export function selectionReducer(state: Selection, action: SelectionAction): Selection {
  switch (action.type) {
    case "clear":
      return emptySelection;
    case "prune": {
      const seats = state.seats.filter((s) => action.available.has(s));
      return seats.length === state.seats.length
        ? state
        : {
            seats,
            notice: "Some seats were just taken and were removed from your selection.",
          };
    }
    case "toggle": {
      if (state.seats.includes(action.seat)) {
        return { seats: state.seats.filter((s) => s !== action.seat), notice: null };
      }
      if (action.status !== "AVAILABLE")
        return { ...state, notice: "That seat is not available." };
      if (state.seats.length >= MAX_SEATS)
        return { ...state, notice: `You can book at most ${MAX_SEATS} seats at a time.` };
      return { seats: [...state.seats, action.seat], notice: null };
    }
  }
}

/** Sum of the per-category prices of the selected seats (minor units). */
export function totalFor(
  selected: readonly string[],
  seats: readonly SeatDef[],
  prices: Record<SeatCategory, number>,
): number {
  const byId = new Map(seats.map((s) => [s.id, s]));
  return selected.reduce(
    (sum, id) => sum + (byId.get(id) ? prices[byId.get(id)!.category] : 0),
    0,
  );
}

/** "A1, A2, B7": stable, human-friendly order. */
export function describeSeats(ids: readonly string[]): string {
  return [...ids]
    .sort(
      (a, b) =>
        a.charAt(0).localeCompare(b.charAt(0)) || Number(a.slice(1)) - Number(b.slice(1)),
    )
    .join(", ");
}
