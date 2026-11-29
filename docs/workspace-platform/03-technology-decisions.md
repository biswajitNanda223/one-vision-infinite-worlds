# 03 Technology decisions

Trade-offs first, then the choice.

## Backend language

|                        | **TypeScript / Node 22** (chosen)                            | Python FastAPI                    | Go                                     |
| ---------------------- | ------------------------------------------------------------ | --------------------------------- | -------------------------------------- |
| Fits this repository   | **Yes**: same language, lint, test, CI, shared `@ovw/*` libs | New toolchain                     | New toolchain                          |
| Workload shape         | I/O-bound orchestration of `git` subprocesses and HTTP       | Same                              | Same, with the best concurrency story  |
| Subprocess + streaming | Good (`execFile`, process groups)                            | Good (`asyncio`)                  | Excellent                              |
| Type safety            | Strict TS, DTOs as interfaces                                | Pydantic gives runtime validation | Strong, compiled                       |
| Operational footprint  | Node runtime                                                 | Python + ASGI server              | **Single static binary**               |
| FUSE                   | Poor (native addon)                                          | Poor                              | **Best** (`go-fuse`, `bazil.org/fuse`) |
| Cost of being wrong    | Low: logic is behind ports                                   | Low                               | Low                                    |

**Decision.** TypeScript for the _control plane_: it is I/O-bound glue around git, the repo already has the
toolchain, and the instructions were not to rewrite or fragment existing tooling. **Go for the Phase 6 data
plane** (the FUSE daemon): it is the only option where a filesystem server is idiomatic. The two meet at a
narrow interface (`GitOperations`), so this is a clean seam, not a rewrite. If the team is Python-first,
FastAPI is a defensible substitute for the control plane; the _architecture_ does not change.

## Repository access and source retrieval

| Technique                                | What it saves                                           | What it does NOT give you                                                   |
| ---------------------------------------- | ------------------------------------------------------- | --------------------------------------------------------------------------- |
| Shallow clone (`--depth`)                | History                                                 | Not selective by path; breaks `log`/`blame`/merge-base                      |
| **Partial clone** (`--filter=blob:none`) | **File contents**, until needed                         | Still downloads every commit and tree                                       |
| **Sparse checkout (cone)**               | Working-tree files, and, with partial clone, the blobs  | A _view_: can't tell you "this file exists remotely" without extra metadata |
| Git `scalar`                             | Maintenance/prefetch conveniences                       | No policy, no dependency awareness                                          |
| **Virtual filesystem (FUSE)**            | Everything: files appear present, fetched on first read | A daemon to build and operate; platform-specific                            |

**Decision.** Phases 1 to 5 use **partial clone + cone sparse checkout**, because it ships on stock git, keeps
every normal git workflow working, and is enough to deliver the headline result (measured: **0.7% of the
working tree, 300 ms** on a 30k-file repo). It does **not** provide a virtual filesystem, and this design
does not pretend it does: remote-versus-local knowledge is computed by us (`ls-files -t` skip-worktree
bits + sizes from the mirror), not inferred from git.

### Two findings that shaped the design (both measured)

1. **`git ls-tree -l` against a partial clone downloads every blob** to learn its size. Planning took 90 s on
   5k files and the dashboard's file view silently pulled the entire repository into a "sparse" workspace.
   _Therefore sizes come from a full bare mirror and a workspace never asks git for sizes._
2. **Cone mode keeps every root-level file** and the files of every ancestor directory. A workspace is
   "your directories + all root files". Large root files therefore cost every workspace; keep roots small.

## Is FUSE appropriate?

**Not yet; yes as Phase 6, behind the same interface.** Reasoning:

- **Benefits**: no per-directory selection (the whole tree is visible, content fetched on first read), instant
  workspace creation, copy-on-write overlays so _modified_ is exact and cheap, one shared blob cache per node.
  This is what CitC actually is.
- **Costs**: a stateful daemon on every node; macOS needs macFUSE/FUSE-T (kernel-extension friction),
  Windows needs WinFsp; latency of first reads; IDEs/watchers/indexers that scan the tree will _fault in
  everything_ (the famous failure mode); crash recovery of the overlay; security of a privileged mount.
- **Why not first**: sparse clone already captures >95% of the benefit for service-scoped work, with none of the
  above. FUSE pays off when developers _browse and grep across_ the monorepo or when selection is hard to predict.
- **Exit criteria to start Phase 6**: workspaces routinely need `expand`; or dependency selection pulls in >10%
  of the repo; or grep/IDE-search across the whole tree is a frequent request. Details and a staged plan in
  [10](10-virtual-filesystem-roadmap.md).

## Workspace storage

| Option                                 | Pros                                       | Cons                                                  |
| -------------------------------------- | ------------------------------------------ | ----------------------------------------------------- |
| **Local disk / PVC per node** (chosen) | Fastest; git needs a real POSIX FS; simple | Workspace pinned to a node                            |
| Shared network volume (NFS/EFS)        | Movable between nodes                      | git on NFS is slow/locky; metadata-heavy              |
| Object storage                         | Cheap, durable                             | Not POSIX; only suitable for **snapshots** and caches |

**Decision.** Working copies on local disk/PVC; **snapshots and build cache are the durable, movable
artifacts** (filesystem today, S3 behind the same port). A node loss costs only unsnapshotted work.

## Build orchestration (Nx vs Turborepo vs Bazel)

Detail in [06](06-build-and-test.md). Summary: **do not force one.** This repo already uses Turborepo and the
platform computes its own cross-language graph; the platform exposes `affected` and ordered batches and
delegates _execution_ to whatever each project declares (`workspace.yaml` tasks, `package.json` scripts,
`bazel test //...`).

## Database and cache

- **PostgreSQL**: relational integrity matters (unique live workspace names, one record per change request,
  permissions) and audit needs durable, queryable, append-only storage. Partial unique indexes enforce
  invariants in the database, not just the code. JSONB holds the plan/results, which are written once and
  read whole.
- **Redis: deliberately omitted in v1.** Nothing needs sub-millisecond shared state: the graph is cached
  in-process per commit, locks are per node. Add Redis when workspaces can move between nodes (distributed
  locks, shared graph cache, rate limits).

## Deployment and CI

- **Docker** (one image, multi-stage, prod deps only) and **Kubernetes** (StatefulSet with a PVC, so a pod
  keeps its disk). **GitLab CI/CD** for the platform's own pipeline _and_ as the consumer of pushed workspace
  branches. See [09](09-deployment-and-operations.md).
