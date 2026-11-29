# Workspace platform: a CitC-inspired developer workspace service

> A developer picks **one service** from a huge monorepo and gets a lightweight, isolated workspace
> containing only that service **and the code it depends on**, develops, builds and tests there, and
> submits a reviewed change to the central repository. Nobody clones the whole monorepo.

| Doc                                                               | What it answers                                                               |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| [01 Assessment and plan](01-assessment-and-plan.md)               | What exists, what is missing, phases, risks, bottlenecks                      |
| [02 Architecture](02-architecture.md)                             | Components, sequence diagrams, lifecycle, failure handling                    |
| [03 Technology decisions](03-technology-decisions.md)             | FastAPI vs Go vs TypeScript, storage, build tools, **FUSE: is it justified?** |
| [04 Repository configuration](04-repository-configuration.md)     | `workspace.yaml` spec and every supported manifest                            |
| [05 API](05-api.md)                                               | Endpoints, request/response shapes, errors                                    |
| [06 Build and test](06-build-and-test.md)                         | Affected-only builds, caching, Nx vs Turborepo vs Bazel                       |
| [07 Data model](07-data-model.md)                                 | PostgreSQL schema and invariants                                              |
| [08 Security](08-security.md)                                     | Threat model, authn/z, credentials, isolation, what is NOT yet safe           |
| [09 Deployment and operations](09-deployment-and-operations.md)   | Docker, Kubernetes, GitLab CI/CD, monitoring                                  |
| [10 Virtual filesystem roadmap](10-virtual-filesystem-roadmap.md) | Phase 6: from sparse checkout toward a real CitC                              |

## What is built (and measured)

Phases 1 to 5 and the core of 7 are implemented in `libs/depgraph` and `apps/workspace-platform`, with a
dashboard in `apps/workspace-dashboard`. **Phase 6 (remote workspaces, virtual filesystem) is
researched and designed, not built.** Be clear about that when you evaluate this.

| Claim                                        | Evidence                                                                                                         |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Only the required source is retrieved        | Real-git tests: unselected files are neither on disk **nor downloaded** (`rev-list --missing`)                   |
| Dependencies are discovered across languages | 24 tests over Python, TypeScript, Go, Bazel, Nx-style `project.json`                                             |
| Every inclusion is explained                 | Each path carries the shortest chain and the file+line that declared it                                          |
| Isolation, restore, expiry                   | 15 lifecycle/build tests, 14 security tests, real git                                                            |
| Credentials never reach a workspace          | Test against a **real authenticated smart-HTTP git server**: token sent, scoped, absent from every `.git/config` |
| It scales                                    | **30,300 files / 176 MB**: workspace in **300 ms vs 6.7 s** full clone, **0.7%** of the working tree             |

Total: **68 platform tests + 24 dependency-graph tests**, run against real `git`, real PostgreSQL and a real
HTTP git server.

### Measured: one service from a 30,300-file monorepo

```text
files in repository                    30300
repository size (tracked)           175.8 MB
projects discovered                      300  in 893 ms (manifests only)
mirror sync (full bare clone)         640 ms
plan for one service                   57 ms   2 directories
workspace: create                     300 ms   202 files on disk / 30098 remote-only
workspace: working tree               1.2 MB   0.7% of a full clone
workspace: blobs never downloaded    30098     of 30905 objects in the repository
FULL clone: time                     6722 ms   working tree 175.8 MB
```

Reproduce: `node apps/workspace-platform/bench/workspace-bench.ts 300 100 6`. **Caveats, honestly:** it is a
synthetic, highly compressible repository (so `.git` size comparisons understate real repositories), the
remote is `file://` (no network latency, which favours the full clone less than it should), and one machine
ran everything. The _ratios_ are the point; re-run on your repository.

## Quick start

```bash
# a throwaway local stack with dev tokens (NEVER in production: see 08-security)
export STORAGE_ROOT=/tmp/ws-platform ALLOW_LOCAL_EXECUTION=true
npm run start --workspace=@ovw/workspace-platform          # :3003, in-memory store, dev auth
npm run dev   --workspace=@ovw/workspace-dashboard         # :5174, proxies /v1 to :3003
```

Dev token format: `dev:<id>:<email>:<roles>:<groups>`, for example `dev:alice:alice@co.com:developer:ml-team`.
The dashboard's login screen has presets.
