# one-vision-infinite-worlds

A Google-style **monorepo** that holds end-to-end system designs and runnable reference
backends for two classics:

|                                                  | Design docs                                                       | Code                                  |
| ------------------------------------------------ | ----------------------------------------------------------------- | ------------------------------------- |
| **BookMyShow** (ticket booking, seat contention) | [`docs/system-design/bookmyshow`](docs/system-design/bookmyshow/) | [`apps/bookmyshow`](apps/bookmyshow/) |
| **Uber** (geo index, dispatch, surge)            | [`docs/system-design/uber`](docs/system-design/uber/)             | [`apps/uber`](apps/uber/)             |

| **Workspace platform** (CitC-inspired: one service, not the whole monorepo) | [`docs/workspace-platform`](docs/workspace-platform/) | [`apps/workspace-platform`](apps/workspace-platform/), [`libs/depgraph`](libs/depgraph/), [`apps/workspace-dashboard`](apps/workspace-dashboard/) |
| **BookMyShow web app** (React) | [`docs/system-design/bookmyshow`](docs/system-design/bookmyshow/) | [`apps/bookmyshow-web`](apps/bookmyshow-web/) |

New to system design? Start at [`docs/system-design/README.md`](docs/system-design/README.md).
Want to understand the repo itself? Read [`docs/monorepo.md`](docs/monorepo.md).

## Clone only what you need

You **do not** need the whole repo. This fetches just one project plus the libraries it
depends on, and downloads file contents lazily:

```bash
# Needs git >= 2.30 and node >= 22
git clone --filter=blob:none --sparse https://github.com/biswajitNanda223/one-vision-infinite-worlds.git ovw
cd ovw
git sparse-checkout set --cone tools          # fetch the mono CLI
node tools/mono/mono.mjs checkout uber         # uber + @ovw/common, geo, http. Nothing else.
npm ci --workspace=@ovw/uber --include-workspace-root
npm test --workspace=@ovw/uber
```

Or in one step with the helper script: `sh tools/mono/clone.sh <url> ovw uber`.

Switch or widen later without re-cloning:

```bash
node tools/mono/mono.mjs add bookmyshow    # also check out bookmyshow
node tools/mono/mono.mjs checkout uber     # back to just uber
node tools/mono/mono.mjs all               # everything
node tools/mono/mono.mjs status
```

Details and the reasoning are in [`docs/monorepo.md`](docs/monorepo.md#sparse-checkout).

## Run it with real infrastructure

The services run in memory with zero setup. To use real Postgres and Redis:

```bash
docker compose up -d postgres redis
export DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres REDIS_URL=redis://localhost:6379
npm test                                   # the same contract tests now also run on Postgres + Redis
npm run bench --workspace=@ovw/bookmyshow  # seat-hold throughput per backend
npm run seed  --workspace=@ovw/bookmyshow  # migrate + demo show
INVENTORY=pg npm start --workspace=@ovw/bookmyshow
REDIS_URL=$REDIS_URL npm start --workspace=@ovw/uber
```

Or everything containerised: `docker compose up --build` (BookMyShow on :3001, Uber on :3002).
One `Dockerfile` builds any app: `docker build --build-arg APP=uber -t ovw-uber .`
(production dependencies only, no compile step). Measured numbers: [`docs/system-design/benchmarks.md`](docs/system-design/benchmarks.md).

## Run the front ends

```bash
# BookMyShow: backend on :3001, React app on :5173 (proxies /api)
npm run dev:bookmyshow
# Workspace platform: API on :3003 (dev tokens, in-memory), dashboard on :5174
export STORAGE_ROOT=/tmp/ws ALLOW_LOCAL_EXECUTION=true && npm run dev:workspaces
```

Both were driven end to end in a real browser (Playwright) during development. Production builds: `npm run build`.

## Layout

```text
apps/                 deployable services (leaves of the dependency graph)
  bookmyshow/         @ovw/bookmyshow
  uber/               @ovw/uber
  bookmyshow-web/     React app for BookMyShow
  workspace-platform/ CitC-inspired workspace service
  workspace-dashboard/ React dashboard for the workspace service
libs/                 shared libraries (no app may be imported by a lib)
  common/             errors, clock, ids
  geo/                haversine + geohash
  http/               tiny JSON router on node:http
  depgraph/           polyglot dependency discovery, plans, cycles, affected analysis
docs/system-design/   the design docs, one folder per system
tools/mono/           the monorepo CLI: sparse checkout + boundary checks
.github/              CODEOWNERS, CI, PR template
```

## Everyday commands

```bash
npm install                 # once, at the root (full checkout)
npm run check               # typecheck + lint + test + format + boundaries
npm run check:affected      # same, but only projects changed vs. the base branch
npm run format              # oxfmt
npm run mono -- list        # projects and their internal dependencies
npm run mono -- check       # enforce dependency boundaries
npm test --workspace=@ovw/uber
```

## Toolchain

| Concern                             | Tool                                                                                             |
| ----------------------------------- | ------------------------------------------------------------------------------------------------ |
| Language                            | TypeScript (strict), runs directly on Node >= 22.18 via type stripping, **no build step in dev** |
| Workspaces                          | npm workspaces                                                                                   |
| Task running + caching + "affected" | [Turborepo](https://turborepo.com)                                                               |
| Lint                                | [oxlint](https://oxc.rs)                                                                         |
| Format                              | oxfmt                                                                                            |
| Tests                               | `node:test`                                                                                      |
| Git hooks                           | `.husky/` + lint-staged (`core.hooksPath`, installed by `npm install`)                           |
| Ownership                           | `.github/CODEOWNERS`                                                                             |

The toolchain is borrowed from the [REA](https://github.com/morluto/rea) project
(Turborepo, oxlint/oxfmt, pinned Node, hooks), which is the reference this repo follows.
