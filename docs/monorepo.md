# The monorepo, explained

## Why a monorepo (the Google argument)

One repository, one trunk, many projects. The benefits are **atomic cross-project changes**
(change `@ovw/geo` and every caller in one commit), **one version of every dependency**
(no diamond-dependency hell), **easy code sharing**, and **one set of tooling and
standards**. The costs are scale: a big repo is slow to clone and slow to build.
Google's answer is tooling: _virtual file systems_ so nobody downloads everything,
_build systems that only rebuild what changed_, and _ownership files and visibility rules_
so size does not turn into chaos. We copy each idea at small scale:

| Google practice                                              | Here                                                              |
| ------------------------------------------------------------ | ----------------------------------------------------------------- |
| Work on a slice, never the whole tree (CitC / sparse client) | **Git partial clone + sparse checkout**, driven by `mono`         |
| Build only what a change affects (Bazel)                     | **Turborepo `--affected`** and `--filter=pkg...`                  |
| `OWNERS` files                                               | **`.github/CODEOWNERS`**                                          |
| Package visibility rules (Bazel `visibility`)                | **`mono check`** boundary rules                                   |
| Presubmit                                                    | **`.husky/pre-commit`, `pre-push`, CI**                           |
| One toolchain version                                        | **`.nvmrc`, `engines`, `packageManager`, pinned devDependencies** |

## Structure and rules

```text
apps/*   deployable. May depend on libs. Never on another app.
libs/*   shared. May depend on other libs. Never on an app.
tools/*  repo tooling.   docs/*  documentation.
```

The dependency graph is a **DAG** that flows `apps → libs`. `npm run mono -- check`
enforces it:

1. Cross-project imports use the package name (`@ovw/geo`), never `../../libs/geo/...`.
2. A project may import only packages declared in its own `package.json`.
3. No deep imports (`@ovw/geo/src/x.ts`); use the package entrypoint.
4. No relative import may escape the project directory.
5. No lib depends on an app; no app depends on an app.

Why this matters for sparse checkout: the _declared_ dependencies are exactly what
`mono checkout` uses to decide which directories to materialise. **An undeclared import
is a project that would silently break in a slice.** The boundary check is what makes
slices trustworthy, and CI proves it per project (see below).

## Sparse checkout

### The three git features, and what each saves

| Feature                         | Flag                                   | Saves                                                                                                                                                      |
| ------------------------------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Partial clone**               | `--filter=blob:none`                   | Downloads commits + trees only. **File contents are fetched on demand.** Saves _network and disk_.                                                         |
| **Sparse checkout (cone mode)** | `--sparse` / `git sparse-checkout set` | Only chosen directories are written to the working tree. Saves _disk and tooling time_.                                                                    |
| **Shallow clone**               | `--depth=1`                            | Truncates history. Saves network, but loses `git log`/`blame` and breaks `turbo --affected`. **Not recommended** for development; fine for CI deploy jobs. |

`mono` combines the first two. After `--filter=blob:none --sparse`, git has the full
history and every directory _name_, but has downloaded file contents only for the paths you
checked out. If you later `git log -p` something outside your slice, git quietly fetches
those blobs just in time.

### How `mono checkout <project>` decides what to check out

```text
selected project dir
+ every transitive internal dependency   (read from package.json "dependencies" on @ovw/*)
+ the project's "mono.paths" extras      (e.g. docs/system-design/uber)
+ always-included: tools, .husky, .github
(root files like package.json, turbo.json are always present in cone mode)
```

Try it: `node tools/mono/mono.mjs deps uber` prints what Uber pulls in.

### Bootstrap problem (why two steps)

A bare `--sparse` clone gives you only root files, so `tools/mono` itself is not on disk
yet. The sequence is therefore: sparse clone → `sparse-checkout set tools` → run `mono`.
`tools/mono/clone.sh` automates this and needs only git and node. `mono` also reads the
project graph from **git's tree** (not the working directory), which is how it can resolve
`uber` before `apps/uber` exists locally.

### Installing and running in a slice

```bash
npm ci --workspace=@ovw/uber --include-workspace-root
npx turbo run typecheck lint test --filter=@ovw/uber...    # "..." = and its dependencies
```

`npm ci --workspace=...` installs only that workspace's dependency graph, and works even
though other workspaces' directories are absent. The shared `package-lock.json`
stays untouched.

### Verified, not assumed

CI job **`isolated`** runs, per app, a fresh `filter: blob:none` + sparse checkout, then
`mono checkout`, `npm ci --workspace`, and typecheck/lint/test for that project and its
dependencies only. If a project secretly needs something outside its declared graph, this
job fails. `check` runs the whole repo with `turbo --affected`.

### Scaling this up

Past a few thousand files you would also want:

- `git config core.fsmonitor true` and `core.untrackedCache true` (faster `git status`).
- `git maintenance start` (background prefetch and commit-graph).
- Remote Turborepo cache (so CI and teammates share build results).
- A `sparse-checkout` profile per team in `mono.paths` / a `teams.json`.
- Past ~1M files: a virtual file system (Microsoft VFS for Git / Scalar, Google's CitC).
  `git` ships `scalar clone` which turns on partial clone + sparse + maintenance for you.

## Adding a new project

1. `mkdir apps/<name>` (or `libs/<name>`), add `package.json` with name `@ovw/<name>`,
   `"type": "module"`, scripts `typecheck`, `lint`, `test`, and declare internal
   deps as `"@ovw/x": "*"`.
2. Copy a `tsconfig.json` (`extends ../../tsconfig.base.json`).
3. Optional: `"mono": { "paths": ["docs/system-design/<name>"] }` so its docs come along.
4. Add a CODEOWNERS line. Add it to the CI `isolated` matrix if it is an app.
5. `npm install && npm run check`.

## Conventions

- **Trunk-based development**: short-lived branches, small PRs, `main` is always green.
- **Commits**: imperative, scoped (`feat(uber): ...`, `fix(geo): ...`).
- **No build step in dev**: sources are `.ts` run by Node's type stripping. Therefore
  the TypeScript subset is _erasable syntax only_ (no `enum`, no `namespace`, no
  constructor parameter properties); `tsc` enforces it with `erasableSyntaxOnly`.
  Imports include the `.ts` extension.
- **Strictness**: `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`.
- **Deploy builds**: for production, compile with `tsc --rewriteRelativeImportExtensions`
  or bundle (esbuild/rolldown) per app. That step belongs in each app's Dockerfile and is
  intentionally not in dev.

## Git hooks

`npm install` runs `tools/mono/prepare.mjs`, which sets `core.hooksPath=.husky`.

- **pre-commit**: lint-staged (format + lint only the staged files).
- **pre-push**: `turbo ... --affected` (typecheck, lint, test for changed projects only).

Hooks never block CI or a sparse clone: `prepare` is best-effort.
