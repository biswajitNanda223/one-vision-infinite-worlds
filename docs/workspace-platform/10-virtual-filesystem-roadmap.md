# 10 Virtual filesystem roadmap (Phase 6)

Status: **research and design. Nothing here is implemented.** The point of writing it down now is that the
interfaces built in Phases 1 to 5 were shaped so that this can arrive without a rewrite.

## What Piper + CitC actually do, and what we have instead

| CitC property                                    | This platform today                                                                                          | Gap                                    |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ | -------------------------------------- |
| The whole repository appears present             | Only selected directories exist; others are **listed** (the dashboard shows them as remote) but not readable | A developer must `expand` to open one  |
| Files fetched on first read                      | Fetched at **checkout** of a directory (git does it in a batch)                                              | Granularity is a directory, not a file |
| Copy-on-write overlay of _your_ changes          | A real git working tree; `diff` finds changes by scanning                                                    | Detecting changes costs a scan         |
| Workspace is a cheap, instant, server-side thing | 0.3 s to create (30k files), but a real clone on a node's disk                                               | Disk per workspace                     |
| Edit from anywhere via the same view             | API file access + whatever IDE reaches the node                                                              | No mount                               |

## Three tiers, each shippable on its own

### Tier A: make remote work frictionless (no FUSE)

- Remote IDE (code-server / VS Code Remote) inside the workspace's pod, over the same storage.
- **Directory-level lazy expansion in the UI**: clicking a remote directory calls `expand` for it.
- **Clone workspaces from the mirror** instead of the code host: the mirror is full and local, so blob fetches are
  disk-speed and the code host sees one fetcher. Needs `uploadpack.allowFilter` on the mirror, a `promisor`
  remote for the mirror and a separate `upstream` remote for push. _Highest ROI item on this list._
- Prefetch policy: when a workspace is created, `git backfill`/batch-fetch likely-needed blobs (dependency
  closure) in one request instead of lazy single-object fetches.

### Tier B: read-only FUSE view (the 80% of CitC)

A Go daemon (`go-fuse`) serving the **mirror's** tree for a commit:

```text
path lookup  → mirror tree (always local, instant)
file read    → blob cache (per node, content-addressed) → mirror → (rarely) code host
write        → refused here; writes go to Tier C's overlay
```

Developers `grep` and browse the _entire_ monorepo without a per-directory decision. The platform's `tree`
endpoint already speaks in "local/remote/mixed"; under FUSE everything becomes "available".

### Tier C: copy-on-write overlay (a real CitC workspace)

```text
workspace = FUSE view of base commit  +  overlay directory (your changes only)
read   : overlay first, then base
write  : copy-up into the overlay
status : "modified/added/deleted" = the overlay itself (no scan)
commit : build a tree from base + overlay; push the branch
```

This also makes **snapshots free** (the overlay _is_ the snapshot) and **workspaces movable** (overlay + base
sha + plan).

## Why FUSE is risky (and the mitigations we would adopt)

| Risk                                                                                                      | Mitigation                                                                                                                                        |
| --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tools that scan everything (IDE indexers, file watchers, `git status`, antivirus) fault in the whole repo | Per-directory access policy; ignore-lists; `git` fsmonitor integration; a "scan guard" that rate-limits and reports                               |
| First-read latency                                                                                        | blob cache on node SSD; prefetch from the dependency closure; readahead                                                                           |
| macOS/Windows                                                                                             | macFUSE or FUSE-T, WinFsp. **Prefer remote workspaces** (Tier A/C on the server, IDE attaches remotely) so developer laptops never mount anything |
| Daemon crash = hung processes                                                                             | supervised, restartable with state in the overlay; kernel timeouts                                                                                |
| Security: privileged mount                                                                                | rootless FUSE (`fusermount3`) in a user namespace; one daemon per workspace pod, not per host                                                     |
| Correctness of `git` over FUSE                                                                            | git needs consistent `stat`/mtime/inode behaviour; test against the git test-suite subset                                                         |

## Exit criteria to _start_ Tier B

Build it when at least one holds, measured on real usage:

1. **> 20% of workspaces call `expand`** after creation (selection is hard to predict), or
2. dependency closure routinely exceeds **~10% of the repository**, or
3. developers repeatedly ask for **cross-repository search / refactoring** that sparse selection blocks.

Otherwise Tier A removes the pain with a fraction of the operational burden.

## How the current code prepares for it

- `GitOperations` is the seam: a `FuseGitOperations` implements the same interface; services do not change.
- `fileStates` already returns `local | remote | modified | added | deleted`; Tier C can answer it from the overlay.
- The plan (`paths`, reasons) stays meaningful: under FUSE it becomes the **prefetch hint** and the **default
  visible set**, not a hard boundary.
- Snapshots are `base sha + patch`; the overlay format can emit the same, so restore keeps working.
