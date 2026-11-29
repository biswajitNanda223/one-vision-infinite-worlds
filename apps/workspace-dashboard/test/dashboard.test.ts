import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ApiError, createApi, explain } from "../src/lib/api.ts";
import { formatBytes, formatPercent, formatRelative } from "../src/lib/format.ts";
import { layoutPlan, NODE_H, NODE_W } from "../src/lib/graph-layout.ts";
import type { GraphNode } from "../src/lib/graph-layout.ts";

describe("formatting", () => {
  test("bytes", () => {
    assert.equal(formatBytes(512), "512 B");
    assert.equal(formatBytes(1536), "1.5 KB");
    assert.equal(formatBytes(175.8 * 1024 * 1024), "176 MB");
    assert.equal(formatBytes(5 * 1024 ** 3), "5.0 GB");
  });
  test("a tiny share is never shown as 0%", () => {
    assert.equal(formatPercent(1.2, 175.8), "0.7%");
    assert.equal(formatPercent(1, 1_000_000), "<0.1%");
    assert.equal(formatPercent(0, 100), "0%");
    assert.equal(formatPercent(50, 100), "50%");
    assert.equal(formatPercent(1, 0), "0%");
  });
  test("relative time reads both ways", () => {
    assert.equal(formatRelative(1_000_000 + 3 * 86_400_000, 1_000_000), "in 3 d");
    assert.equal(formatRelative(1_000_000 - 2 * 3_600_000, 1_000_000), "2 h ago");
    assert.equal(formatRelative(1_000_000 + 30_000, 1_000_000), "in 1 min");
  });
});

describe("dependency graph layout", () => {
  const node = (id: string, reason: GraphNode["reason"], via: string[]): GraphNode => ({
    id,
    label: id,
    reason,
    via,
  });
  const nodes: GraphNode[] = [
    node("prediction-api", "selected", ["prediction-api"]),
    node("co-database", "dependency", ["prediction-api", "co-database"]),
    node("co-auth", "dependency", ["prediction-api", "co-auth"]),
    node("co-logging", "dependency", ["prediction-api", "co-database", "co-logging"]),
    node("infrastructure/config", "declared-include", []),
  ];
  test("columns follow the SHORTEST chain computed by the resolver, so picture and text agree", () => {
    const l = layoutPlan(nodes);
    const depth = Object.fromEntries(l.nodes.map((n) => [n.id, n.depth]));
    assert.deepEqual(depth, {
      "prediction-api": 0,
      "co-auth": 1,
      "co-database": 1,
      "co-logging": 2,
      "infrastructure/config": 0,
    });
  });
  test("edges join consecutive chain members, deduplicated", () => {
    const l = layoutPlan(nodes);
    const keys = l.edges.map((e) => `${e.from}>${e.to}`).sort();
    assert.deepEqual(keys, [
      "co-database>co-logging",
      "prediction-api>co-auth",
      "prediction-api>co-database",
    ]);
  });
  test("no two nodes overlap and everything fits inside the reported size", () => {
    const l = layoutPlan(nodes);
    for (const a of l.nodes) {
      assert.ok(
        a.x + NODE_W <= l.width && a.y + NODE_H <= l.height,
        `${a.id} inside canvas`,
      );
      for (const b of l.nodes) {
        if (a !== b)
          assert.ok(a.x !== b.x || Math.abs(a.y - b.y) >= NODE_H, `${a.id} vs ${b.id}`);
      }
    }
  });
  test("an empty plan lays out without crashing", () => {
    const l = layoutPlan([]);
    assert.deepEqual([l.nodes.length, l.edges.length], [0, 0]);
  });
});

describe("API client", () => {
  test("sends the bearer token only in the Authorization header, never in the URL", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const api = createApi(async (url, init) => {
      seen.push({ url, init: init! });
      return new Response("[]", { status: 200 });
    }, "TOKEN123");
    await api.repositories();
    await api.plan("rep 1", ["a/b"], ["x"]);
    assert.equal(
      (seen[0]!.init.headers as Record<string, string>)["authorization"],
      "Bearer TOKEN123",
    );
    assert.ok(seen.every((s) => !s.url.includes("TOKEN123")));
    assert.equal(seen[1]!.url, "/v1/repositories/rep%201/plan");
    assert.deepEqual(JSON.parse(seen[1]!.init.body as string), {
      select: ["a/b"],
      extraPaths: ["x"],
    });
  });
  test("errors carry the server code and are explained for humans", async () => {
    for (const [status, text] of [
      [401, /sign in again/],
      [403, /Not allowed/],
      [404, /Not found/],
      [503, /Unavailable/],
      [500, /internal error/],
      [400, /bad thing/],
    ] as const) {
      const api = createApi(
        async () =>
          new Response(JSON.stringify({ error: { code: "X", message: "bad thing" } }), {
            status,
          }),
        "t",
      );
      const err = await api.me().catch((e: unknown) => e);
      assert.ok(err instanceof ApiError);
      assert.match(explain(err), text);
    }
    assert.match(explain(new TypeError("fetch failed")), /Can't reach/);
  });
});
