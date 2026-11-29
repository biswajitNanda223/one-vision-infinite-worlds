# 01 Assessment and plan

## 1. What the repository already had

Inspected before writing any platform code.

| Area            | Finding                                                                                        | Decision                                                                                                                                 |
| --------------- | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Layout          | npm workspaces: `apps/*`, `libs/*`; TypeScript on Node 22, **no build step** (type stripping)  | Reuse. The platform is another workspace package                                                                                         |
| Task running    | Turborepo (`turbo run ... --affected`)                                                         | Reuse as the build orchestrator for **this** repo (see [06](06-build-and-test.md))                                                       |
| Lint/format     | oxlint + oxfmt, strict `tsconfig`, hooks, CI                                                   | Reuse; extended with one-version, ownership, doc-link and commit-message policies                                                        |
| Sparse checkout | `tools/mono` CLI: partial clone + cone sparse, project graph from `package.json` `@ovw/*` deps | **Gap**: knows only npm deps, no explanations, no lifecycle. Superseded in capability by `@ovw/depgraph`, kept as the zero-server client |
| Data stores     | Postgres + Redis already used by the BookMyShow/Uber services                                  | Reuse Postgres. Redis not needed in v1                                                                                                   |
| Ownership       | `.github/CODEOWNERS`                                                                           | Reuse concept for project-level permissions                                                                                              |

### Architectural gaps (what a CitC-like platform needs that did not exist)

1. **Polyglot dependency discovery with explanations**: only npm edges were understood.
2. **A model of "where is this file"**: present, remote-only, modified, added, deleted.
3. **Workspace lifecycle**: identity, isolation, expiry, snapshot/restore, quotas, audit.
4. **Authorization at source-retrieval time**: a client must not be able to pull a directory it may not read.
5. **Affected-only, cached execution** keyed by _content_, honest about what cannot run locally.
6. **A change-request path** into GitHub/GitLab that preserves normal review.
7. **A server that holds the credentials**, so clients and workspaces never do.

## 2. Target architecture

See [02 Architecture](02-architecture.md). In one paragraph: a **control plane** (this service) owns identity,
policy, metadata and the dependency graph; a **data plane** (per-node workspace storage + a full bare mirror
per repository) holds the bytes; developers reach their workspace through the API, a remote IDE or, later, a
FUSE mount. **Git stays the source of truth**: workspaces are ordinary git clones, so every normal git
operation still works.

## 3. Implementation phases and status

| Phase | Scope                                                | Status                                                                                                                     |
| ----- | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| 1     | Repository discovery and project configuration       | **Done**: registry, mirror, manifest discovery, `workspace.yaml`                                                           |
| 2     | Sparse checkout + partial clone workspaces           | **Done**: blobless clone, cone sparse set, lazy blobs                                                                      |
| 3     | Dependency resolution and automatic source selection | **Done**: 6 manifest kinds, explanations, cycles, manual includes, denied paths                                            |
| 4     | Isolation and lifecycle                              | **Done**: ownership, quotas, expiry, snapshot/restore, conflict and overlap detection, audit                               |
| 5     | Build/test and affected detection                    | **Done**: impacted set, ordered parallel batches, content-addressed cache. **Local execution only**                        |
| 6     | Remote workspaces and virtual filesystem             | **Designed** ([10](10-virtual-filesystem-roadmap.md)); not built                                                           |
| 7     | Monitoring, security, hardening                      | **Core done**: OIDC, RBAC, audit, scoped credentials, metrics. Sandboxed execution and multi-node scheduling **not built** |

## 4. Risks and scalability bottlenecks

| Risk / bottleneck                                              | Why it bites                                                                                                                                                    | Mitigation / status                                                                                                      |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| **Asking a partial clone for blob sizes downloads every blob** | `git ls-tree -l` needs each blob's size. We hit this: planning took **90 s** on 5k files, and the file view downloaded the whole repo into a "sparse" workspace | **Fixed**: sizes come from a full mirror; workspaces never ask. Regression-tested                                        |
| Mirror disk                                                    | A full bare mirror per repository (5-50 GB typical)                                                                                                             | One copy per repo per node, not per developer. Shard repos across nodes                                                  |
| `fileStates` is O(files)                                       | Lists every tracked path (1e5+ files = ~10 MB JSON, ~100 ms git)                                                                                                | Cached 2 s; directory-scoped listing is the next step; FUSE removes the problem ([10](10-virtual-filesystem-roadmap.md)) |
| Remote code execution                                          | Builds run developer commands                                                                                                                                   | **Disabled by default**; env isolated; **needs a sandbox runner in production** ([08](08-security.md))                   |
| Workspaces are pinned to one node                              | State is on local disk                                                                                                                                          | Affinity + shared volume or object-store snapshots (Phase 6); API is stateless apart from this                           |
| In-process workspace locks                                     | `KeyedMutex` is per process                                                                                                                                     | Single node per workspace today; DB advisory locks when a workspace can move                                             |
| Lazy blob fetches hit the code host                            | N developers x lazy fetches                                                                                                                                     | Clone workspaces **from the mirror** (roadmap), so the code host sees one fetcher                                        |
| Manifest-only Bazel parsing                                    | Macros hide deps                                                                                                                                                | Use `bazel query` where Bazel is the source of truth ([06](06-build-and-test.md))                                        |
| Monorepo scale of the graph                                    | 100k-project repos                                                                                                                                              | Graph cached per commit; incremental update from `git diff` of manifests is the next optimisation                        |
| Large-file/LFS repositories                                    | LFS objects bypass partial clone                                                                                                                                | Not handled; LFS needs its own sparse policy                                                                             |

## 5. What was deliberately not done

- A FUSE filesystem (justified in [03](03-technology-decisions.md) and [10](10-virtual-filesystem-roadmap.md) as the _next_ step, not the first).
- A Kubernetes operator, multi-node scheduling, and a hosted remote IDE (deployment guidance in [09](09-deployment-and-operations.md)).
- Bazel/Nx **execution**; the dependency model reads their manifests, execution is pluggable.
