import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  affectedBy,
  buildBatches,
  discoverGraph,
  resolveSelection,
  SelectionError,
} from "../src/index.ts";
import { COMPANY, repo } from "./fixture.ts";

const graph = await discoverGraph(repo(COMPANY));
const deps = (name: string): string[] =>
  graph
    .dependenciesOf(name)
    .map((e) => e.to)
    .sort();

describe("discovery", () => {
  test("finds projects across Python, TypeScript, Go and Bazel with sensible kinds", () => {
    const byPath = Object.fromEntries(
      [...graph.projects.values()].map((p) => [p.path, p]),
    );
    assert.equal(byPath["services/prediction-api"]?.language, "python");
    assert.equal(byPath["services/prediction-api"]?.kind, "service"); // from workspace.yaml
    assert.equal(byPath["apps/frontend"]?.language, "typescript");
    assert.equal(byPath["apps/frontend"]?.kind, "app"); // inferred from apps/
    assert.equal(byPath["services/auth-api"]?.language, "go");
    assert.equal(byPath["services/notification-api"]?.language, "bazel");
    assert.equal(byPath["shared/logging"]?.kind, "library");
    assert.equal(byPath["agents/genie-agent"]?.kind, "agent");
    assert.equal(byPath["apps/analytics"]?.kind, "app"); // project.json projectType
  });

  test("merges workspace.yaml with the pyproject at the same path (tasks come from yaml)", () => {
    const p = graph.get("prediction-api")!;
    assert.deepEqual(p.manifests.sort(), ["pyproject.toml", "workspace.yaml"]);
    assert.equal(p.tasks["test"], "pytest -q");
  });

  test("Python: PEP 621 names (normalised, extras, markers), uv path sources, poetry path deps", () => {
    assert.deepEqual(deps("prediction-api"), [
      "co-authentication",
      "co-database",
      "co-logging",
      "path:infrastructure/config",
    ]);
    assert.deepEqual(deps("genie-agent"), ["prediction-api"]);
    assert.deepEqual(deps("adk-agent"), ["co-logging"]);
  });

  test("TypeScript, Go replace directives, Bazel labels and Nx implicit deps", () => {
    assert.deepEqual(deps("@co/frontend"), ["@co/ui-kit"]);
    assert.deepEqual(deps("github.com/co/auth-api"), ["github.com/co/authlib"]);
    assert.deepEqual(deps("services/notification-api"), ["co-logging"]); // ":local" and @pip ignored, comment ignored
    assert.deepEqual(deps("analytics"), ["@co/ui-kit", "co-database"]);
  });

  test("third-party packages (numpy, react) are not nodes or edges", () => {
    assert.ok(![...graph.projects.keys()].some((n) => /numpy|react/.test(n)));
  });

  test("every edge records the file and detail that produced it", () => {
    const e = graph
      .dependenciesOf("prediction-api")
      .find((x) => x.to === "co-authentication")!;
    assert.equal(e.kind, "python");
    assert.equal(e.evidence.file, "services/prediction-api/pyproject.toml");
    assert.match(e.evidence.detail, /tool\.uv\.sources\.co-authentication\.path/);
  });

  test("a malformed manifest becomes a warning, not a failure", async () => {
    const g = await discoverGraph(
      repo({ "apps/ok/package.json": '{"name":"ok"}', "apps/bad/package.json": "{nope" }),
    );
    assert.ok(g.get("ok"));
    assert.equal(g.warnings.length, 1);
    assert.match(g.warnings[0]!, /apps\/bad\/package\.json/);
  });

  test("duplicate names are disambiguated by path, and unknown path refs warn", async () => {
    const g = await discoverGraph(
      repo({
        "a/package.json": '{"name":"dup"}',
        "b/package.json": '{"name":"dup"}',
        "c/pyproject.toml": '[tool.uv.sources]\nx = { path = "../missing" }\n',
      }),
    );
    assert.deepEqual([...g.projects.keys()].sort(), ["b", "c", "dup"]);
    assert.ok(g.warnings.some((w) => /duplicate project name "dup"/.test(w)));
    assert.ok(g.warnings.some((w) => /does not match any directory/.test(w)));
  });

  test("graph round-trips through JSON", async () => {
    const { DependencyGraph } = await import("../src/index.ts");
    const again = DependencyGraph.fromJSON(JSON.parse(JSON.stringify(graph.toJSON())));
    assert.equal(again.edges.length, graph.edges.length);
    assert.equal(again.projectForFile("shared/logging/x.py")?.name, "co-logging");
  });
});

describe("resolution", () => {
  test("selecting prediction-api pulls exactly its transitive deps, config, and always-include", () => {
    const plan = resolveSelection(graph, { select: ["prediction-api"] });
    assert.deepEqual(plan.paths, [
      "infrastructure/config",
      "scripts/bootstrap",
      "services/prediction-api",
      "shared/authentication",
      "shared/database",
      "shared/logging",
    ]);
    // unrelated projects are NOT included
    for (const p of [
      "apps/frontend",
      "apps/admin",
      "services/auth-api",
      "agents/genie-agent",
    ]) {
      assert.ok(!plan.paths.includes(p), p);
    }
  });

  test("every inclusion is explained, with the shortest chain and its evidence", () => {
    const plan = resolveSelection(graph, { select: ["prediction-api"] });
    const logging = plan.inclusions.find((i) => i.path === "shared/logging")!;
    assert.equal(logging.reason, "dependency");
    assert.deepEqual(logging.via, ["prediction-api", "co-logging"]); // direct edge beats the chain via co-database
    assert.match(logging.explanation, /shared\/logging is required by prediction-api/);
    assert.ok(logging.evidence?.file.endsWith("pyproject.toml"));
    const cfg = plan.inclusions.find((i) => i.path === "infrastructure/config")!;
    assert.match(
      cfg.explanation,
      /workspace\.yaml depends_on path:infrastructure\/config/,
    );
    assert.equal(
      plan.inclusions.find((i) => i.path === "scripts/bootstrap")!.reason,
      "always",
    );
    assert.equal(
      plan.inclusions.find((i) => i.path === "services/prediction-api")!.reason,
      "selected",
    );
  });

  test("selecting by directory works; unknown selections are rejected clearly", () => {
    assert.deepEqual(resolveSelection(graph, { select: ["apps/admin"] }).roots, [
      "@co/admin",
    ]);
    assert.throws(() => resolveSelection(graph, { select: ["nope"] }), SelectionError);
  });

  test("manual includes are added, normalised, and labelled", () => {
    const plan = resolveSelection(graph, {
      select: ["@co/admin"],
      extraPaths: ["./docs//guide/", "apps/frontend"],
    });
    assert.ok(plan.paths.includes("docs/guide"));
    assert.equal(plan.inclusions.find((i) => i.path === "docs/guide")!.reason, "manual");
    assert.equal(
      plan.inclusions.find((i) => i.path === "apps/frontend")!.project,
      "@co/frontend",
    );
  });

  test("nested paths collapse into the minimal sparse set", () => {
    const plan = resolveSelection(graph, {
      select: ["@co/admin"],
      extraPaths: ["shared/ui-kit/src"],
    });
    assert.ok(plan.paths.includes("shared/ui-kit"));
    assert.ok(!plan.paths.includes("shared/ui-kit/src"));
  });

  test("denied paths are never included, even when something depends on them", async () => {
    const g = await discoverGraph(
      repo({
        ...COMPANY,
        "workspace.yaml":
          COMPANY["workspace.yaml"]! +
          '  secret-user:\n    path: services/secret-user\n    depends_on: ["path:infrastructure/secrets"]\n',
        "services/secret-user/main.py": "",
      }),
    );
    const plan = resolveSelection(g, {
      select: ["secret-user"],
      extraPaths: ["infrastructure/secrets/key.pem"],
    });
    assert.ok(!plan.paths.some((p) => p.startsWith("infrastructure/secrets")));
    assert.equal(
      plan.warnings.filter((w) => /denied by repository policy/.test(w)).length,
      2,
    );
  });
});

const cyc = await discoverGraph(
  repo({
    "shared/a/package.json": JSON.stringify({ name: "a", dependencies: { b: "*" } }),
    "shared/b/package.json": JSON.stringify({ name: "b", dependencies: { c: "*" } }),
    "shared/c/package.json": JSON.stringify({ name: "c", dependencies: { a: "*" } }),
    "apps/x/package.json": JSON.stringify({ name: "x", dependencies: { a: "*" } }),
    "shared/solo/package.json": JSON.stringify({ name: "solo" }),
  }),
);

describe("cycles", () => {
  test("detects the cycle, reports it once, and still resolves a finite plan", () => {
    assert.deepEqual(cyc.findCycles(), [["a", "b", "c"]]);
    const plan = resolveSelection(cyc, { select: ["x"] });
    assert.deepEqual(plan.paths, ["apps/x", "shared/a", "shared/b", "shared/c"]);
    assert.deepEqual(plan.cycles, [["a", "b", "c"]]);
    assert.ok(plan.warnings.some((w) => /a → b → c → a/.test(w)));
  });

  test("a cycle elsewhere in the repo does not warn a workspace that cannot reach it", () => {
    assert.deepEqual(resolveSelection(cyc, { select: ["solo"] }).cycles, []);
  });

  test("a very deep chain does not overflow the stack", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 5000; i++) {
      files[`p/p${i}/package.json`] = JSON.stringify({
        name: `p${i}`,
        dependencies: i < 4999 ? { [`p${i + 1}`]: "*" } : {},
      });
    }
    const g = await discoverGraph(repo(files));
    assert.deepEqual(g.findCycles(), []);
    assert.equal(resolveSelection(g, { select: ["p0"] }).paths.length, 5000);
  });
});

describe("affected", () => {
  test("a change in a shared lib impacts every dependent across languages", () => {
    const r = affectedBy(graph, ["shared/logging/log.py"]);
    assert.deepEqual(r.changed, ["co-logging"]);
    assert.deepEqual(r.impacted, [
      "adk-agent",
      "analytics", // implicit dep on co-database via project.json
      "co-authentication",
      "co-database",
      "co-logging",
      "genie-agent", // via prediction-api
      "prediction-api",
      "services/notification-api", // Bazel
    ]);
  });

  test("changes in a leaf impact only that leaf; unmapped files are reported", () => {
    const r = affectedBy(graph, ["apps/admin/src/a.ts", "README.md"]);
    assert.deepEqual(r.impacted, ["@co/admin"]);
    assert.deepEqual(r.unmapped, ["README.md"]);
    assert.equal(r.global, false);
  });

  test("a global file (lockfile) impacts everything real, never virtual path nodes", () => {
    const r = affectedBy(graph, ["package-lock.json"]);
    assert.equal(r.global, true);
    assert.ok(!r.impacted.some((n) => n.startsWith("path:")));
    assert.ok(r.impacted.includes("@co/frontend") && r.impacted.includes("co-logging"));
  });

  test("change under a config dir impacts the services that declared it", () => {
    assert.deepEqual(affectedBy(graph, ["infrastructure/config/app.yaml"]).impacted, [
      "genie-agent",
      "prediction-api",
    ]);
  });

  test("build batches put dependencies first and group independent projects", () => {
    const { batches, cyclic } = buildBatches(graph, [
      "prediction-api",
      "co-database",
      "co-logging",
      "co-authentication",
    ]);
    assert.deepEqual(batches, [
      ["co-logging"],
      ["co-authentication", "co-database"],
      ["prediction-api"],
    ]);
    assert.deepEqual(cyclic, []);
  });

  test("build batches survive cycles by grouping them", async () => {
    const g = await discoverGraph(
      repo({
        "a/package.json": JSON.stringify({ name: "a", dependencies: { b: "*" } }),
        "b/package.json": JSON.stringify({ name: "b", dependencies: { a: "*" } }),
        "c/package.json": JSON.stringify({ name: "c", dependencies: { a: "*" } }),
      }),
    );
    const { batches, cyclic } = buildBatches(g, ["a", "b", "c"]);
    assert.deepEqual(batches, [["a", "b"], ["c"]]);
    assert.deepEqual(cyclic, [["a", "b"]]);
  });
});
