import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertBoundaries,
  findImports,
  resolveProject,
  sparsePaths,
  transitiveDeps,
} from "./lib.mjs";

const projects = [
  { name: "@ovw/common", short: "common", kind: "lib", dir: "libs/common", deps: [] },
  { name: "@ovw/geo", short: "geo", kind: "lib", dir: "libs/geo", deps: ["@ovw/common"] },
  {
    name: "@ovw/uber",
    short: "uber",
    kind: "app",
    dir: "apps/uber",
    deps: ["@ovw/geo"],
    extraPaths: ["docs/system-design/uber"],
  },
  { name: "@ovw/bms", short: "bms", kind: "app", dir: "apps/bms", deps: ["@ovw/common"] },
];

test("resolveProject accepts name, short name and path", () => {
  assert.equal(resolveProject(projects, "@ovw/uber").dir, "apps/uber");
  assert.equal(resolveProject(projects, "uber").dir, "apps/uber");
  assert.equal(resolveProject(projects, "apps/uber/").dir, "apps/uber");
  assert.throws(() => resolveProject(projects, "nope"), /unknown project/);
});

test("transitiveDeps walks the graph", () => {
  assert.deepEqual(
    transitiveDeps(projects[2], projects).map((p) => p.name),
    ["@ovw/common", "@ovw/geo"],
  );
});

test("sparsePaths = project + deps + extra paths + always-included, nothing else", () => {
  const paths = sparsePaths([projects[2]], projects);
  assert.deepEqual(paths, [
    ".github",
    ".husky",
    "apps/uber",
    "docs/system-design/uber",
    "libs/common",
    "libs/geo",
    "tools",
  ]);
  assert.ok(!paths.includes("apps/bms"));
});

test("findImports handles static, re-export, side-effect and dynamic imports", () => {
  const src = `import a from "x";\nimport type { B } from '@ovw/geo';\nexport { c } from "./c.ts";\nimport "./side.ts";\nconst d = await import("dyn");`;
  assert.deepEqual(findImports(src), ["x", "@ovw/geo", "./c.ts", "./side.ts", "dyn"]);
});

test("boundaries: allowed and forbidden imports", () => {
  const uber = projects[2];
  const ok = [
    { file: "apps/uber/src/a.ts", spec: "@ovw/geo" },
    { file: "apps/uber/src/a.ts", spec: "./b.ts" },
  ];
  assert.deepEqual(assertBoundaries(uber, projects, ok), []);
  const bad = [
    { file: "apps/uber/src/a.ts", spec: "@ovw/common" },
    { file: "apps/uber/src/a.ts", spec: "@ovw/bms" },
    { file: "apps/uber/src/a.ts", spec: "../../bms/src/x.ts" },
    { file: "apps/uber/src/a.ts", spec: "@ovw/geo/src/haversine.ts" },
  ];
  assert.equal(assertBoundaries(uber, projects, bad).length, 4);
});
