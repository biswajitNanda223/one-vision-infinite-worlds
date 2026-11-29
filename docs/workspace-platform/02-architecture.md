# 02 Architecture

## High-level

```mermaid
flowchart LR
  subgraph Clients
    UI[Developer dashboard]
    IDE[Remote IDE / CLI]
  end
  UI & IDE -->|"HTTPS + OIDC bearer"| API

  subgraph CP["Control plane (apps/workspace-platform)"]
    API[HTTP API]
    AUTHN[Authentication<br/>OIDC verify]
    POL[Policy engine<br/>RBAC + project grants]
    REPO[Repository manager<br/>registry · mirrors · discovery]
    DEP[Dependency graph engine<br/>libs/depgraph]
    WS[Workspace manager<br/>lifecycle · snapshots · expiry]
    SRC[Source retrieval engine<br/>sparse · partial clone · file states]
    BLD[Build and test engine<br/>affected · batches · cache]
    CR[Change request service]
    AUD[Audit]
  end

  API --> AUTHN --> POL
  API --> REPO --> DEP
  API --> WS --> SRC
  API --> BLD
  API --> CR
  WS & BLD & CR & REPO --> AUD

  DB[(PostgreSQL<br/>metadata · audit)]
  CP --> DB
  subgraph DP["Data plane (per node)"]
    MIR[(Full bare mirrors<br/>one per repo)]
    WSD[(Workspaces<br/>blobless clones, sparse)]
    SNP[(Snapshots<br/>binary patches)]
    CACHE[(Build cache<br/>content-addressed)]
  end
  REPO --> MIR
  SRC --> WSD
  WS --> SNP
  BLD --> CACHE
  MIR & WSD -->|"git over HTTPS<br/>creds injected per command"| HOST[(GitHub / GitLab)]
  CR -->|"REST: MR / PR"| HOST
  HOST -->|"push branch ⇒ pipeline"| CI[GitLab CI/CD]
```

**Design stance.** Git stays the central source of truth and the transport. The platform adds a _control
plane_ around it (identity, policy, dependency knowledge, lifecycle) and keeps _bytes_ in two shapes: a full
bare **mirror** per repository (cheap metadata, instant sizes) and per-developer **blobless sparse clones**
(only what you asked for, fetched lazily).

### The component contract

| #   | Component               | Code                                                  | Responsibility                                                              | State                         |
| --- | ----------------------- | ----------------------------------------------------- | --------------------------------------------------------------------------- | ----------------------------- |
| 1   | Repository Manager      | `services/repositories.ts`                            | Registry, mirror sync, graph per commit, plan resolution with authorization | metadata (PG) + mirror (disk) |
| 2   | Workspace Manager       | `services/workspaces.ts`                              | Create/expand/snapshot/restore/expire/delete, ownership, quotas, file I/O   | metadata (PG)                 |
| 3   | Git Operations Service  | `adapters/git-cli.ts` behind `GitOperations`          | Every git command, with injected credentials                                | none                          |
| 4   | Source Retrieval Engine | `GitOperations.fileStates` + `services/tree.ts`       | Present / remote / modified / added / deleted per file and per directory    | derived                       |
| 5   | Dependency Graph Engine | `libs/depgraph`                                       | Discover projects from manifests, resolve, explain, cycles, affected        | cached per (repo, commit)     |
| 6   | Workspace Storage       | `STORAGE_ROOT/{mirrors,workspaces,snapshots,cache}`   | Bytes                                                                       | disk (PVC)                    |
| 7   | Build and Test Engine   | `services/builds.ts` + `CommandRunner` + `BuildCache` | Impacted set, ordered parallel batches, cache                               | PG + cache                    |
| 8   | Authn/Authz             | `adapters/auth.ts`, `services/policy.ts`              | OIDC verification, roles from groups, grants                                | PG                            |
| 9   | Audit and Monitoring    | `services/audit.ts`, `metrics.ts`                     | Append-only trail, Prometheus text, structured logs                         | PG                            |

Every component sits behind an interface in `src/ports.ts` (git, store, review provider, credentials, token
verifier, command runner, build cache), so each can be replaced (a FUSE-backed `GitOperations`, a Kubernetes
`CommandRunner`, an S3 `BuildCache`) without touching service logic.

## Sequence: create a workspace

```mermaid
sequenceDiagram
  autonumber
  actor Dev as Developer
  participant API as API
  participant Pol as Policy
  participant Repo as Repository Manager
  participant Dep as Dependency Graph
  participant Mir as Mirror (full bare)
  participant WS as Workspace Manager
  participant Git as Git Ops
  participant Host as GitHub/GitLab

  Dev->>API: POST /v1/workspaces {repo, select:[prediction-api]}
  API->>Pol: verify token, may read repo?
  API->>Repo: plan(select, ref)
  Repo->>Mir: sync if stale (git fetch)
  Mir->>Host: fetch (token injected as scoped header)
  Repo->>Dep: graph at commit (manifests only)
  Dep->>Mir: read pyproject.toml / package.json / ...
  Repo->>Pol: which projects may this user read?
  Repo-->>API: plan: paths + reasons + warnings + size estimate
  API->>WS: provision (quota, name unique, size limit)
  WS-->>Dev: 202 {status: creating}
  WS->>Git: clone --filter=blob:none --no-checkout
  Git->>Host: commits + trees only (no file contents)
  WS->>Git: sparse-checkout set --cone <paths>
  WS->>Git: checkout -b ws/alice/feat <baseSha>
  Git->>Host: fetch ONLY the blobs under <paths>
  WS->>WS: status = ready, audit
  Dev->>API: GET /v1/workspaces/:id (poll)
```

## Sequence: edit, test, submit

```mermaid
sequenceDiagram
  autonumber
  actor Dev
  participant API
  participant WS as Workspace Manager
  participant Bld as Build Engine
  participant Run as Command Runner
  participant CRs as Change Requests
  participant Git as Git Ops
  participant Host as GitLab/GitHub

  Dev->>API: PUT /content (edit a file)
  API->>WS: write (path must be inside the plan, no .git, no symlink escape)
  Dev->>API: POST /builds {tasks:[test], scope: affected}
  API->>Bld: start
  Bld->>Git: diff vs base (temp index, real index untouched)
  Bld->>Bld: affectedBy(graph, changed) ⇒ impacted
  Bld->>Bld: split: here vs "built by CI"
  loop batches in dependency order
    Bld->>Bld: key = hash(task, command, git tree ids of project+deps)
    alt cache hit
      Bld-->>Bld: reuse result
    else miss
      Bld->>Run: run command (minimal env, timeout)
    end
  end
  Dev->>API: POST /change-requests {title}
  API->>CRs: submit
  CRs->>CRs: write access? every touched project writable? denied paths?
  CRs->>Git: merge-tree vs target (in memory)
  alt conflicts
    CRs-->>Dev: 409 + conflicting files (nothing pushed)
  else clean
    CRs->>Git: commit, push branch
    Git->>Host: push (token injected)
    CRs->>Host: create MR/PR
    Host-->>Host: CI pipeline runs on the branch; humans review; merge
  end
```

## Workspace lifecycle

```mermaid
stateDiagram-v2
  [*] --> creating: POST /workspaces
  creating --> ready: clone + sparse + checkout ok
  creating --> failed: any step fails (dir removed, audited)
  ready --> ready: expand · edit · build · extend
  ready --> expired: past deadline (sweeper)
  ready --> deleted: DELETE
  expired --> [*]
  deleted --> [*]
  failed --> [*]
  note right of ready
    Rolling TTL: activity pushes the deadline out,
    never past the hard lifetime cap.
  end note
```

- **Snapshot before removal.** Both _delete_ and _expire_ first write a binary patch of every change
  (committed + uncommitted + untracked) if there are any. **Removal is never data loss.**
- **Restore** recreates a workspace at the snapshot's **original base commit** (not today's `main`),
  includes the directories of changed files even if they were manual additions, and re-applies the patch.
- Names are unique per developer and repository **among live workspaces**, so a deleted name is reusable.

## Concurrency and conflicts

| Situation                          | Behaviour                                                                                       |
| ---------------------------------- | ----------------------------------------------------------------------------------------------- |
| Two operations on one workspace    | Serialised by a per-workspace mutex (one git command at a time)                                 |
| Two developers, same repo          | Independent clones and branches; no shared mutable state                                        |
| Same file edited in two workspaces | `GET /changes` lists the overlap **before** anyone submits                                      |
| Your base is behind `main`         | `POST /conflicts` runs `git merge-tree` in memory: real conflicts, not just "same file touched" |
| Submit with conflicts              | **Refused** (409) with the conflicting files; nothing is pushed                                 |
| Re-submit after more edits         | Pushes to the same branch and **updates the existing** change request                           |

## Failure handling

| Failure                                     | Detection                                          | Handling                                                                                                                                     |
| ------------------------------------------- | -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Clone/checkout fails (host down, bad creds) | git exits non-zero                                 | Workspace becomes `failed` with the reason, **directory removed**, audit `error`; user can retry                                             |
| Crash mid-provision                         | rows stuck in `creating`                           | Sweeper treats them like any expired workspace; dir is removed (idempotent `rm -rf`)                                                         |
| Code host unreachable during MR creation    | provider error → `UNAVAILABLE`                     | Branch is already pushed; retry submit (idempotent: updates/creates the MR)                                                                  |
| Build command hangs                         | timeout                                            | Whole process **group** killed; result `failed` with `[killed: exceeded N ms]`                                                               |
| Build crashes the platform step             | caught                                             | Build marked failed with an internal-error entry; platform keeps running                                                                     |
| Snapshot fails during expiry                | caught and logged                                  | Workspace is **not** silently dropped: the error is logged; deletion proceeds only after the attempt (see risk note in [08](08-security.md)) |
| Audit write fails                           | swallowed + counted (`audit_write_failures_total`) | The request is not broken by its own bookkeeping; alert on the counter                                                                       |
| DB down                                     | `/ready` → 503                                     | Load balancer stops routing; in-flight git work completes                                                                                    |
| Corrupt/missing mirror                      | git error on sync                                  | Re-clone is idempotent: delete `mirrors/<id>.git`, sync                                                                                      |
| SIGTERM                                     | handler                                            | Stop accepting, **wait for in-flight provisioning and builds**, close pools                                                                  |

## Security architecture (summary)

Detail in [08](08-security.md). **Deny by default**; OIDC verified server-side; roles come from IdP **groups**
(never from request fields); repository grants plus project-level restrictions enforced at _plan time_ so
unauthorized source is never fetched; credentials live only in server memory and are injected per git command
as an origin-scoped header; workspaces and the frontend never see them; every state change and every denial
is audited in an append-only table.
