import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ApiError, createApi, explain } from "../src/lib/api.ts";
import { userIdFor } from "../src/lib/identity.ts";
import { formatMoney } from "../src/lib/money.ts";
import { parseRoute } from "../src/lib/router.ts";
import {
  MAX_SEATS,
  describeSeats,
  emptySelection,
  groupByRow,
  selectionReducer,
  totalFor,
} from "../src/lib/seats.ts";
import type { SeatDef, SelectionAction } from "../src/lib/seats.ts";
import { formatRuntime, remaining } from "../src/lib/time.ts";

const PRICES = { RECLINER: 90_000, PREMIUM: 45_000, EXECUTIVE: 30_000, NORMAL: 20_000 };
const seats: SeatDef[] = [
  { id: "B2", row: "B", number: 2, category: "PREMIUM" },
  { id: "A1", row: "A", number: 1, category: "RECLINER" },
  { id: "B1", row: "B", number: 1, category: "PREMIUM" },
  { id: "A10", row: "A", number: 10, category: "RECLINER" },
  { id: "A2", row: "A", number: 2, category: "RECLINER" },
];

describe("seat selection rules", () => {
  // NOTE: no default parameter: an explicit `undefined` ("unknown seat") must stay undefined.
  const toggle = (
    seat: string,
    ...rest: [status?: "AVAILABLE" | "HELD" | "BOOKED" | undefined]
  ): SelectionAction => ({
    type: "toggle",
    seat,
    status: rest.length > 0 ? rest[0] : "AVAILABLE",
  });
  const apply = (actions: SelectionAction[]) =>
    actions.reduce(selectionReducer, emptySelection);

  test("select and deselect", () => {
    assert.deepEqual(apply([toggle("A1"), toggle("A2")]).seats, ["A1", "A2"]);
    assert.deepEqual(apply([toggle("A1"), toggle("A2"), toggle("A1")]).seats, ["A2"]);
  });

  test("a taken, held or unknown seat cannot be selected, and the user is told", () => {
    for (const status of ["BOOKED", "HELD", undefined] as const) {
      const s = apply([toggle("A1", status)]);
      assert.deepEqual(s.seats, []);
      assert.match(s.notice ?? "", /not available/);
    }
  });

  test(`at most ${MAX_SEATS} seats; the 7th is refused with a reason, earlier picks are kept`, () => {
    const six = ["A1", "A2", "A3", "A4", "A5", "A6"].map((s) => toggle(s));
    const s = apply([...six, toggle("A7")]);
    assert.equal(s.seats.length, MAX_SEATS);
    assert.match(s.notice ?? "", /at most 6/);
    assert.deepEqual(
      apply([...six, toggle("A7"), toggle("A6")]).seats.length,
      5,
      "deselecting still works at the cap",
    );
  });

  test("prune removes seats someone else took and explains; no-op when nothing changed", () => {
    const picked = apply([toggle("A1"), toggle("A2")]);
    const same = selectionReducer(picked, {
      type: "prune",
      available: new Set(["A1", "A2", "B1"]),
    });
    assert.equal(same, picked, "identity preserved: no re-render");
    const after = selectionReducer(picked, { type: "prune", available: new Set(["A2"]) });
    assert.deepEqual(after.seats, ["A2"]);
    assert.match(after.notice ?? "", /just taken/);
    assert.deepEqual(selectionReducer(picked, { type: "clear" }), emptySelection);
  });
});

describe("seat layout and pricing", () => {
  test("rows are ordered and seats within a row are numeric, not alphabetic (A2 before A10)", () => {
    const rows = groupByRow(seats);
    assert.deepEqual(
      rows.map((r) => r.row),
      ["A", "B"],
    );
    assert.deepEqual(
      rows[0]!.seats.map((s) => s.id),
      ["A1", "A2", "A10"],
    );
    assert.equal(rows[1]!.category, "PREMIUM");
  });

  test("total is the sum of per-category prices in integer minor units", () => {
    assert.equal(totalFor(["A1", "B1", "B2"], seats, PRICES), 90_000 + 45_000 + 45_000);
    assert.equal(totalFor([], seats, PRICES), 0);
    assert.equal(totalFor(["ZZ"], seats, PRICES), 0, "unknown seat contributes nothing");
  });

  test("seats are described in natural order", () => {
    assert.equal(describeSeats(["B1", "A10", "A2", "A1"]), "A1, A2, A10, B1");
  });
});

describe("formatting", () => {
  test("money is rupees from paise with Indian digit grouping", () => {
    assert.equal(formatMoney(90_000), "₹900");
    assert.equal(formatMoney(12_345_600), "₹1,23,456");
    assert.equal(formatMoney(150), "₹1.50");
    assert.equal(formatMoney(0), "₹0");
  });

  test("countdown label and expiry", () => {
    assert.deepEqual(remaining(1_000_000 + 247_000, 1_000_000), {
      ms: 247_000,
      expired: false,
      label: "4:07",
    });
    assert.deepEqual(
      remaining(1_000_000 + 59_001, 1_000_000).label,
      "1:00",
      "rounds UP so it never shows 0:00 while live",
    );
    assert.deepEqual(remaining(1_000, 5_000), { ms: 0, expired: true, label: "0:00" });
    assert.equal(formatRuntime(169), "2h 49m");
  });

  test("user ids are safe slugs; blank names are rejected", () => {
    assert.equal(userIdFor("  Asha K.  "), "usr_asha-k");
    assert.equal(userIdFor("<script>alert(1)</script>"), "usr_script-alert-1-script");
    assert.equal(userIdFor("   "), "");
    assert.equal(userIdFor("!!!"), "");
  });
});

describe("routing", () => {
  test("hash routes", () => {
    assert.deepEqual(parseRoute(""), { name: "home" });
    assert.deepEqual(parseRoute("#/"), { name: "home" });
    assert.deepEqual(parseRoute("#/movie/mov_1"), { name: "movie", movieId: "mov_1" });
    assert.deepEqual(parseRoute("#/show/shw%201"), { name: "show", showId: "shw 1" });
    assert.deepEqual(parseRoute("#/booking/bkg_1"), {
      name: "booking",
      bookingId: "bkg_1",
    });
    assert.deepEqual(parseRoute("#/bookings"), { name: "bookings" });
    for (const bad of ["#/movie", "#/movie/a/b", "#/nope", "#/bookings/x"])
      assert.deepEqual(parseRoute(bad), { name: "notfound" }, bad);
  });
});

describe("API client", () => {
  const reply = (status: number, body: unknown) => async () =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

  test("sends the user header and idempotency key; paths are encoded", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const api = createApi(async (url, init) => {
      seen.push({ url, init: init! });
      return new Response("{}", { status: 201 });
    }, "usr_a");
    await api.pay("hld_1", "tok_ok", "key-1");
    await api.showDetails("shw/../x");
    const headers = seen[0]!.init.headers as Record<string, string>;
    assert.equal(headers["x-user-id"], "usr_a");
    assert.equal(headers["idempotency-key"], "key-1");
    assert.equal(seen[0]!.url, "/api/bookings");
    assert.deepEqual(JSON.parse(seen[0]!.init.body as string), {
      holdId: "hld_1",
      paymentToken: "tok_ok",
    });
    assert.equal(
      seen[1]!.url,
      "/api/shows/shw%2F..%2Fx",
      "an id cannot escape its path segment",
    );
  });

  test("server errors become ApiError with the stable code, and each has a human message", async () => {
    for (const [status, code, expected] of [
      [409, "CONFLICT", /just took/],
      [410, "EXPIRED", /expired/],
      [402, "PAYMENT_FAILED", /declined/],
      [404, "NOT_FOUND", /couldn't find/],
      [500, "INTERNAL", /our side/],
    ] as const) {
      const api = createApi(
        reply(status, { error: { code, message: "raw server text" } }),
        "u",
      );
      const err = await api.hold("s", ["A1"]).catch((e: unknown) => e);
      assert.ok(err instanceof ApiError);
      assert.equal((err as ApiError).code, code);
      assert.match(explain(err), expected);
      assert.ok(
        !explain(err).includes("raw server text"),
        "internals are not shown to users",
      );
    }
  });

  test("network failure and garbage responses are handled, not thrown raw", async () => {
    const down = createApi(async () => {
      throw new TypeError("fetch failed");
    }, "u");
    assert.match(
      explain(await down.movies("b").catch((e: unknown) => e)),
      /Can't reach the server/,
    );
    const garbage = createApi(reply(200, "<html>proxy error</html>"), "u");
    const err = await garbage.movies("b").catch((e: unknown) => e);
    assert.equal((err as ApiError).code, "BAD_RESPONSE");
  });
});
