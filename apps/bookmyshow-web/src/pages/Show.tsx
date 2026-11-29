import { useEffect, useMemo, useReducer, useState } from "react";
import { useAsync, useNow, usePolling } from "../hooks.ts";
import { ApiError, explain } from "../lib/api.ts";
import type { Api, Hold, ShowDetails } from "../lib/api.ts";
import { formatMoney } from "../lib/money.ts";
import { href } from "../lib/router.ts";
import {
  CATEGORY_LABEL,
  MAX_SEATS,
  describeSeats,
  emptySelection,
  groupByRow,
  selectionReducer,
  totalFor,
} from "../lib/seats.ts";
import type { SeatCategory, SeatRow, SeatStatus, Selection } from "../lib/seats.ts";
import { formatShowTime, remaining } from "../lib/time.ts";
import type { Remaining } from "../lib/time.ts";
import { Load } from "./ui.tsx";

const POLL_MS = 5000;

interface ActiveHold {
  hold: Hold;
  /** One key per hold: retrying a payment (double click, flaky network) can never charge twice. */
  idempotencyKey: string;
}

export function ShowPage({ api, showId }: { api: Api; showId: string }) {
  const details = useAsync(() => api.showDetails(showId), `show:${showId}`);
  return (
    <section className="page">
      <Load state={details}>{(d) => <SeatSelection api={api} details={d} />}</Load>
    </section>
  );
}

/** All the state and side effects of picking, holding and paying for seats. */
function useSeatBooking(api: Api, details: ShowDetails) {
  const { show, screen } = details;
  const [selection, dispatch] = useReducer(selectionReducer, emptySelection);
  const [active, setActive] = useState<ActiveHold | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: "error" | "info"; text: string } | null>(
    null,
  );
  const [payWith, setPayWith] = useState("tok_ok");
  const now = useNow(1000);

  const map = useAsync(() => api.seatMap(show.id), `seats:${show.id}`);
  // While a hold is active we own the seats; polling would only show them as "held" by us.
  usePolling(map.reload, POLL_MS, active === null);

  const status = useMemo(
    () => new Map<string, SeatStatus>((map.data ?? []).map((s) => [s.seatId, s.status])),
    [map.data],
  );
  const rows = useMemo(() => groupByRow(screen.seats), [screen.seats]);
  const total = totalFor(selection.seats, screen.seats, show.priceByCategory);

  // Another person may take a seat while we are looking at it: drop it from our selection.
  useEffect(() => {
    if (active === null && map.data) {
      dispatch({
        type: "prune",
        available: new Set(
          map.data.filter((s) => s.status === "AVAILABLE").map((s) => s.seatId),
        ),
      });
    }
  }, [map.data, active]);

  const left = active ? remaining(active.hold.expiresAt, now) : null;
  const reloadMap = map.reload;
  // Expiry is an EVENT at a known time: schedule it, instead of polling state from an effect.
  useEffect(() => {
    if (!active) return;
    const timer = setTimeout(
      () => {
        setActive(null);
        dispatch({ type: "clear" });
        setMessage({ kind: "error", text: explain(new ApiError(410, "EXPIRED", "")) });
        reloadMap();
      },
      Math.max(0, active.hold.expiresAt - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [active, reloadMap]);

  async function holdSeats(): Promise<void> {
    setBusy(true);
    setMessage(null);
    try {
      const hold = await api.hold(show.id, selection.seats);
      setActive({ hold, idempotencyKey: crypto.randomUUID() });
    } catch (err) {
      setMessage({ kind: "error", text: explain(err) });
      map.reload(); // show what is really free now
    } finally {
      setBusy(false);
    }
  }

  async function changeSeats(): Promise<void> {
    if (!active) return;
    setBusy(true);
    try {
      await api.release(active.hold.id); // give the seats back immediately, not after 5 minutes
    } catch {
      /* already expired or released: either way they are free */
    } finally {
      setActive(null);
      setBusy(false);
      map.reload();
    }
  }

  async function pay(): Promise<void> {
    if (!active) return;
    setBusy(true);
    setMessage(null);
    try {
      const booking = await api.pay(active.hold.id, payWith, active.idempotencyKey);
      rememberBooking(booking.id);
      window.location.hash = href.booking(booking.id);
    } catch (err) {
      setMessage({ kind: "error", text: explain(err) });
      // A decline releases the seats server-side; an expiry already did. Either way the hold is over.
      if (
        err instanceof ApiError &&
        (err.code === "PAYMENT_FAILED" || err.code === "EXPIRED")
      ) {
        setActive(null);
        dispatch({ type: "clear" });
        map.reload();
      }
    } finally {
      setBusy(false);
    }
  }

  return {
    selection,
    dispatch,
    active,
    busy,
    message,
    payWith,
    setPayWith,
    map,
    status,
    rows,
    total,
    left,
    holdSeats,
    changeSeats,
    pay,
  };
}

function SeatSelection({ api, details }: { api: Api; details: ShowDetails }) {
  const { show, movie, theatre, screen } = details;
  const b = useSeatBooking(api, details);
  const { selection, dispatch, active, map, status, rows, total, left } = b;
  return (
    <div className="seat-layout">
      <div>
        <p>
          <a href={href.movie(movie.id)}>← {movie.title}</a>
        </p>
        <h1>{movie.title}</h1>
        <p className="muted">
          {theatre.name} · {screen.name} · {formatShowTime(show.startsAt)}
        </p>
        <ul className="legend" aria-label="Seat legend">
          <li>
            <span className="swatch seat available" /> Available
          </li>
          <li>
            <span className="swatch seat selected" /> Your selection
          </li>
          <li>
            <span className="swatch seat taken" /> Taken
          </li>
        </ul>
        {map.error !== undefined && map.data !== undefined && (
          <output className="notice info">
            Reconnecting… seat availability may be out of date.
          </output>
        )}
        <div className="screen" aria-hidden="true">
          <span>SCREEN THIS WAY</span>
        </div>
        <SeatMap
          rows={rows}
          prices={show.priceByCategory}
          status={status}
          selected={selection.seats}
          locked={active !== null}
          loading={map.loading}
          onToggle={(seat, st) => dispatch({ type: "toggle", seat, status: st })}
        />
      </div>
      <SummaryPanel
        selection={selection}
        total={total}
        active={active}
        left={left}
        busy={b.busy}
        message={b.message}
        payWith={b.payWith}
        onPayWith={b.setPayWith}
        onHold={b.holdSeats}
        onPay={b.pay}
        onChange={b.changeSeats}
      />
    </div>
  );
}

interface SeatMapProps {
  rows: SeatRow[];
  prices: Record<SeatCategory, number>;
  status: ReadonlyMap<string, SeatStatus>;
  selected: readonly string[];
  locked: boolean;
  loading: boolean;
  onToggle: (seat: string, status: SeatStatus | undefined) => void;
}

function SeatMap({
  rows,
  prices,
  status,
  selected,
  locked,
  loading,
  onToggle,
}: SeatMapProps) {
  return (
    <fieldset className="seatmap" aria-busy={loading}>
      <legend className="sr">Seat map</legend>
      {(["RECLINER", "PREMIUM", "EXECUTIVE", "NORMAL"] as SeatCategory[]).map((cat) => {
        const catRows = rows.filter((r) => r.category === cat);
        if (catRows.length === 0) return null;
        return (
          <div className="tier" key={cat}>
            <h3>
              {CATEGORY_LABEL[cat]} · {formatMoney(prices[cat])}
            </h3>
            {catRows.map((r) => (
              <div className="row" key={r.row}>
                <span className="row-label" aria-hidden="true">
                  {r.row}
                </span>
                {r.seats.map((seat) => {
                  const st = status.get(seat.id);
                  const picked = selected.includes(seat.id);
                  const free = st === "AVAILABLE";
                  const state = picked ? "selected" : free ? "available" : "taken";
                  return (
                    <button
                      key={seat.id}
                      className={`seat ${state}`}
                      aria-label={`Seat ${seat.id}, ${CATEGORY_LABEL[cat]}, ${formatMoney(prices[cat])}, ${state === "taken" ? "taken" : state}`}
                      aria-pressed={picked}
                      disabled={locked || (!free && !picked) || st === undefined}
                      onClick={() => onToggle(seat.id, st)}
                    >
                      {seat.number}
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
        );
      })}
    </fieldset>
  );
}

interface SummaryProps {
  selection: Selection;
  total: number;
  active: ActiveHold | null;
  left: Remaining | null;
  busy: boolean;
  message: { kind: "error" | "info"; text: string } | null;
  payWith: string;
  onPayWith: (token: string) => void;
  onHold: () => void;
  onPay: () => void;
  onChange: () => void;
}

function SummaryPanel(p: SummaryProps) {
  const { active, left, busy, selection } = p;
  return (
    <aside className="summary" aria-label="Booking summary">
      <h2>Your booking</h2>
      <div aria-live="polite">
        {selection.notice && <p className="notice info">{selection.notice}</p>}
        {p.message &&
          (p.message.kind === "error" ? (
            <p className="notice error" role="alert">
              {p.message.text}
            </p>
          ) : (
            <output className="notice info">{p.message.text}</output>
          ))}
      </div>

      {selection.seats.length === 0 && !active ? (
        <p className="muted">Pick up to {MAX_SEATS} seats.</p>
      ) : (
        <dl>
          <dt>Seats</dt>
          <dd data-testid="chosen-seats">
            {describeSeats(active ? active.hold.seatIds : selection.seats)}
          </dd>
          <dt>Total</dt>
          <dd className="total" data-testid="total">
            {formatMoney(active ? active.hold.amount : p.total)}
          </dd>
        </dl>
      )}

      {!active ? (
        <button
          className="primary wide"
          disabled={selection.seats.length === 0 || busy}
          onClick={p.onHold}
        >
          {busy ? "Holding…" : "Hold seats & continue"}
        </button>
      ) : (
        <div className="pay" data-testid="pay-panel">
          <p
            className={`timer ${left && left.ms < 60_000 ? "urgent" : ""}`}
            role="timer"
            aria-live="off"
          >
            Seats held for <strong data-testid="countdown">{left?.label}</strong>
          </p>
          <fieldset>
            <legend>Payment</legend>
            <label>
              <input
                type="radio"
                name="pay"
                checked={p.payWith === "tok_ok"}
                onChange={() => p.onPayWith("tok_ok")}
              />{" "}
              Test card (succeeds)
            </label>
            <label>
              <input
                type="radio"
                name="pay"
                checked={p.payWith === "tok_decline"}
                onChange={() => p.onPayWith("tok_decline")}
              />{" "}
              Test card (is declined)
            </label>
          </fieldset>
          <button className="primary wide" disabled={busy} onClick={p.onPay}>
            {busy ? "Processing…" : `Pay ${formatMoney(active.hold.amount)}`}
          </button>
          <button className="link" disabled={busy} onClick={p.onChange}>
            Change seats
          </button>
        </div>
      )}
    </aside>
  );
}

const BOOKINGS_KEY = "showtime.bookings";

export function rememberBooking(id: string): void {
  try {
    const ids = JSON.parse(window.localStorage.getItem(BOOKINGS_KEY) ?? "[]") as string[];
    window.localStorage.setItem(
      BOOKINGS_KEY,
      JSON.stringify([id, ...ids.filter((x) => x !== id)].slice(0, 50)),
    );
  } catch {
    /* storage unavailable: the booking still exists server-side and on the ticket page */
  }
}

export function rememberedBookings(): string[] {
  try {
    return JSON.parse(window.localStorage.getItem(BOOKINGS_KEY) ?? "[]") as string[];
  } catch {
    return [];
  }
}
