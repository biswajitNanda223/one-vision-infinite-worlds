#!/usr/bin/env node
// mono — tiny zero-dependency monorepo CLI.
//
//   mono list                      list projects and their internal deps
//   mono deps <project>            transitive internal deps of a project
//   mono clone <url> <dir> <proj…> partial + sparse clone of just those projects
//   mono checkout <proj…>          replace the sparse set (projects + deps)
//   mono add <proj…>               add projects to the sparse set
//   mono all                       disable sparse checkout (full tree)
//   mono status                    show what is checked out
//   mono check                     boundaries + one-version policy + CODEOWNERS coverage (CI)
//   mono check-docs                fail on broken relative markdown links (CI)
//   mono commit-msg <file>         validate a Conventional Commit subject (git hook)
//
// <proj> is a package name ("@ovw/uber"), a short name ("uber") or a path.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ALWAYS_INCLUDED,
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

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WORKSPACE_ROOTS = ["apps", "libs"];

/** Project directories: the union of what git knows (HEAD) and what is on disk. */
function projectDirs() {
  const dirs = new Set();
  try {
    const out = execFileSync(
      "git",
      ["ls-tree", "--name-only", "HEAD", ...WORKSPACE_ROOTS.map((g) => `${g}/`)],
      {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    for (const line of out.split("\n")) if (line) dirs.add(line);
  } catch {
    // not a git checkout (tarball): rely on disk only
  }
  for (const group of WORKSPACE_ROOTS) {
    const groupDir = join(root, group);
    if (!existsSync(groupDir)) continue;
    for (const entry of readdirSync(groupDir)) dirs.add(`${group}/${entry}`);
  }
  return [...dirs].sort();
}

/** package.json from disk if checked out; otherwise lazily from git (a partial clone fetches just that blob). */
function readManifest(dir) {
  const onDisk = join(root, dir, "package.json");
  if (existsSync(onDisk)) return JSON.parse(readFileSync(onDisk, "utf8"));
  try {
    const text = execFileSync("git", ["show", `HEAD:${dir}/package.json`], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return JSON.parse(text);
  } catch {
    return undefined; // a directory without a package.json is not a project
  }
}

/**
 * The full project graph, even in a sparse checkout where most projects are NOT on disk.
 * This is what lets `mono checkout uber` work before apps/ and libs/ exist locally.
 */
function loadProjects() {
  const projects = [];
  for (const dir of projectDirs()) {
    const pkg = readManifest(dir);
    if (!pkg?.name) continue;
    const internal = Object.keys({
      ...pkg.dependencies,
      ...pkg.devDependencies,
      ...pkg.peerDependencies,
    }).filter((n) => n.startsWith("@ovw/"));
    projects.push({
      name: pkg.name,
      short: dir.split("/")[1],
      kind: dir.startsWith("apps/") ? "app" : "lib",
      dir,
      deps: internal,
      external: { ...pkg.dependencies, ...pkg.devDependencies },
      extraPaths: pkg.mono?.paths ?? [],
    });
  }
  return projects;
}

const git = (args, opts = {}) =>
  execFileSync("git", args, { cwd: root, stdio: "inherit", ...opts });

function sparseSet(names) {
  const projects = loadProjects();
  const paths = sparsePaths(
    names.map((n) => resolveProject(projects, n)),
    projects,
  );
  git(["sparse-checkout", "set", "--cone", ...paths]);
  console.log(`\nChecked out: ${paths.join(", ")}`);
}

function usage() {
  console.log(
    readFileSync(fileURLToPath(import.meta.url), "utf8")
      .split("\n")
      .slice(1, 14)
      .map((l) => l.replace(/^\/\/ ?/, ""))
      .join("\n"),
  );
}

const [cmd, ...args] = process.argv.slice(2);

switch (cmd) {
  case "list": {
    for (const p of loadProjects()) {
      console.log(
        `${p.kind.padEnd(4)} ${p.name.padEnd(22)} ${p.dir.padEnd(24)} -> ${p.deps.join(", ") || "-"}`,
      );
    }
    break;
  }
  case "deps": {
    const projects = loadProjects();
    const start = resolveProject(projects, args[0]);
    for (const d of transitiveDeps(start, projects)) console.log(d.name);
    break;
  }
  case "clone": {
    const [url, dir, ...names] = args;
    if (!url || !dir || names.length === 0) {
      console.error("usage: mono clone <url> <dir> <project…>");
      process.exit(2);
    }
    // Blobless + sparse: only commits/trees are downloaded up front; file
    // contents are fetched lazily, and only for paths in the sparse set.
    execFileSync("git", ["clone", "--filter=blob:none", "--sparse", url, dir], {
      stdio: "inherit",
    });
    // A bare --sparse clone only has root files; fetch the CLI itself, then let it resolve deps.
    execFileSync("git", ["sparse-checkout", "set", "--cone", "tools"], {
      stdio: "inherit",
      cwd: dir,
    });
    execFileSync("node", ["tools/mono/mono.mjs", "checkout", ...names], {
      stdio: "inherit",
      cwd: dir,
    });
    break;
  }
  case "checkout": {
    if (args.length === 0) {
      console.error("usage: mono checkout <project…>");
      process.exit(2);
    }
    sparseSet(args);
    break;
  }
  case "add": {
    if (args.length === 0) {
      console.error("usage: mono add <project…>");
      process.exit(2);
    }
    const current = execFileSync("git", ["sparse-checkout", "list"], {
      cwd: root,
      encoding: "utf8",
    })
      .split("\n")
      .filter(Boolean);
    const projects = loadProjects();
    const wanted = sparsePaths(
      args.map((n) => resolveProject(projects, n)),
      projects,
    );
    git(["sparse-checkout", "set", "--cone", ...new Set([...current, ...wanted])]);
    break;
  }
  case "all": {
    git(["sparse-checkout", "disable"]);
    break;
  }
  case "status": {
    try {
      console.log(
        execFileSync("git", ["sparse-checkout", "list"], { cwd: root, encoding: "utf8" }),
      );
    } catch {
      console.log("sparse checkout is not enabled (full tree).");
    }
    break;
  }
  case "check": {
    const projects = loadProjects();
    const violations = [];
    for (const p of projects) {
      if (!existsSync(join(root, p.dir))) continue; // not checked out (sparse)
      const files = [];
      walk(join(root, p.dir), files);
      const found = files.flatMap((f) =>
        findImports(readFileSync(f, "utf8")).map((spec) => ({
          file: relative(root, f),
          spec,
        })),
      );
      violations.push(...assertBoundaries(p, projects, found));
    }
    // Repo-wide policies (computed from git, so they also work inside a sparse checkout).
    violations.push(
      ...findVersionConflicts(
        projects.map((p) => ({ project: p.dir, deps: p.external })),
      ),
    );
    const codeowners = join(root, ".github", "CODEOWNERS");
    if (existsSync(codeowners)) {
      violations.push(
        ...findUnownedProjects(
          projects,
          parseCodeowners(readFileSync(codeowners, "utf8")),
        ),
      );
    }
    if (violations.length) {
      console.error(
        "Dependency boundary violations:\n" +
          violations.map((v) => `  - ${v}`).join("\n"),
      );
      process.exit(1);
    }
    console.log(
      `boundaries ok (${projects.length} projects; always-included: ${ALWAYS_INCLUDED.join(", ")})`,
    );
    break;
  }
  case "commit-msg": {
    // Used by .husky/commit-msg: `mono commit-msg <file>`
    const problem = validateCommitMessage(readFileSync(args[0], "utf8"));
    if (problem) {
      console.error(problem);
      process.exit(1);
    }
    break;
  }
  case "check-docs": {
    const mdFiles = [];
    const collect = (dir) => {
      for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
        if (["node_modules", ".git", ".turbo", "dist"].includes(e.name)) continue;
        const rel = dir ? `${dir}/${e.name}` : e.name;
        if (e.isDirectory()) collect(rel);
        else if (rel.endsWith(".md"))
          mdFiles.push({ path: rel, text: readFileSync(join(root, rel), "utf8") });
      }
    };
    collect("");
    // In a sparse checkout, links into directories that are not checked out are not errors.
    const present = (p) => existsSync(join(root, p));
    const broken = findBrokenLinks(mdFiles, present, (from, rel) =>
      join(dirname(from), rel.split("#")[0]).replaceAll("\\", "/"),
    ).filter((b) => !isSparseAbsent(b));
    if (broken.length) {
      console.error(
        "Broken documentation links:\n" + broken.map((b) => `  - ${b}`).join("\n"),
      );
      process.exit(1);
    }
    console.log(`docs ok (${mdFiles.length} markdown files)`);
    break;
  }
  default:
    usage();
    process.exit(cmd ? 2 : 0);
}

/** True when a "broken" link targets a project directory excluded by sparse checkout. */
function isSparseAbsent(message) {
  try {
    execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd: root,
      stdio: "ignore",
    });
    const list = execFileSync("git", ["sparse-checkout", "list"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return list.trim().length > 0 && /apps\/|libs\/|docs\//.test(message);
  } catch {
    return false;
  }
}

function walk(dir, out) {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist") continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|mjs|js)$/.test(entry)) out.push(full);
  }
}
