import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertBoundaries,
  findBrokenLinks,
  findImports,
  findUnownedProjects,
  findVersionConflicts,
  parseCodeowners,
  resolveProject,
  sparsePaths,
  transitiveDeps,
  validateCommitMessage,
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

test("one-version policy flags divergent ranges and ignores internal packages", () => {
  const conflicts = findVersionConflicts([
    { project: "a", deps: { pg: "^8.1.0", "@ovw/x": "*" } },
    { project: "b", deps: { pg: "^8.1.0", react: "^19.0.0" } },
    { project: "c", deps: { pg: "^7.0.0", "@ovw/x": "^1" } },
  ]);
  assert.equal(conflicts.length, 1);
  assert.match(conflicts[0], /"pg".*\^8\.1\.0 \(a, b\).*\^7\.0\.0 \(c\)/);
  assert.deepEqual(
    findVersionConflicts([
      { project: "a", deps: { pg: "1" } },
      { project: "b", deps: { pg: "1" } },
    ]),
    [],
  );
});

test("CODEOWNERS: the catch-all does not count as ownership", () => {
  const rules = parseCodeowners("# c\n*  @a\n/apps/uber/  @b @c\n\n/libs/ @d\n");
  assert.deepEqual(
    rules.map((r) => r.pattern),
    ["*", "/apps/uber/", "/libs/"],
  );
  const projects = [{ dir: "apps/uber" }, { dir: "libs/geo" }, { dir: "apps/new-thing" }];
  assert.deepEqual(findUnownedProjects(projects, rules), [
    "apps/new-thing has no dedicated CODEOWNERS entry",
  ]);
});

test("conventional commit subjects", () => {
  assert.equal(validateCommitMessage("feat(uber): add surge\n\nbody"), null);
  assert.equal(validateCommitMessage("fix!: drop old api"), null);
  assert.equal(validateCommitMessage("Merge branch 'x'"), null);
  assert.match(validateCommitMessage("added stuff"), /type\(scope\)/);
  assert.match(validateCommitMessage("feat: "), /type\(scope\)/);
});

test("broken relative markdown links are found, external and anchors ignored", () => {
  const files = [
    {
      path: "docs/a.md",
      text: "[ok](b.md) [web](https://x.y) [anchor](#h) [bad](missing.md#s)",
    },
  ];
  const exists = (p) => p === "docs/b.md";
  const resolve = (from, rel) => "docs/" + rel.split("#")[0];
  assert.deepEqual(findBrokenLinks(files, exists, resolve), [
    "docs/a.md: broken link missing.md",
  ]);
});
