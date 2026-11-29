# 05 API

Base path `/v1`. JSON in, JSON out. Auth: `Authorization: Bearer <OIDC token>` on every `/v1` route.
Implemented in `apps/workspace-platform/src/http/api.ts`; exercised end to end in `test/api.test.ts`.

**Errors** are always `{ "error": { "code", "message" } }`:
`400 INVALID` · `401 UNAUTHENTICATED` · `402 PAYMENT_FAILED` (unused here) · `403 FORBIDDEN` ·
`404 NOT_FOUND` · `409 CONFLICT` · `410 EXPIRED` · `503 UNAVAILABLE`. Unknown errors are `500` with no detail.
Other users' workspaces are **404, never 403**, so ids cannot be probed.

## Probes

|                |                                                                                                                                             |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health`  | liveness                                                                                                                                    |
| `GET /ready`   | `503` if PostgreSQL is unreachable                                                                                                          |
| `GET /metrics` | Prometheus text: `workspaces_created_total`, `builds_started_total{scope}`, `change_requests_submitted_total`, `audit_write_failures_total` |

## Identity

`GET /v1/me` → `{ id, email, name, roles, groups }`.

## Repositories

| Method & path                            | Who   | Notes                                                                                                                                                                                |
| ---------------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /v1/repositories`                  | admin | `{ name, provider: github\|gitlab\|local, remoteUrl, projectRef, defaultBranch?, credentialRef? }`. A `remoteUrl` containing credentials is rejected                                 |
| `GET /v1/repositories`                   | any   | Only repositories you can read; `credentialRef` is never returned                                                                                                                    |
| `POST /v1/repositories/:id/sync`         | write | Fetch into the mirror                                                                                                                                                                |
| `GET /v1/repositories/:id/projects?ref=` | read  | `{ baseSha, baseRef, projects[], cycles[][], warnings[] }`. Each project: `name, path, language, kind, dependsOn[], dependents[], tasks[]`. **Projects you may not read are absent** |
| `POST /v1/repositories/:id/plan`         | read  | `{ ref?, select[], extraPaths[] }` → the plan (below). `select` must be non-empty                                                                                                    |

### The plan

```jsonc
{
  "baseRef": "main",
  "baseSha": "ba35…",
  "plan": {
    "roots": ["prediction-api"],
    "paths": [
      "infrastructure/config",
      "services/prediction-api",
      "shared/authentication",
      "shared/database",
      "shared/logging",
    ],
    "inclusions": [
      {
        "path": "shared/logging",
        "project": "co-logging",
        "reason": "dependency",
        "via": ["prediction-api", "co-database", "co-logging"],
        "evidence": {
          "file": "shared/database/pyproject.toml",
          "detail": "pyproject.toml project.dependencies: co-logging",
        },
        "explanation": "shared/logging is required by co-database (chain: prediction-api → co-database → co-logging) — …",
      },
    ],
    "cycles": [],
    "warnings": [],
  },
  "estimate": { "files": 12, "bytes": 5321 }, // what will be downloaded
  "repository": { "files": 20, "bytes": 13346 }, // the whole repo, for comparison
}
```

`reason` ∈ `selected | dependency | manual | always | declared-include`.

## Workspaces

| Method & path                                                                  | Notes                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/workspaces`                                                          | `{ repositoryId, name, select[], extraPaths[], ref?, ttlHours? }` → **`202`** with `status: "creating"`; poll `GET`. Name `^[a-z0-9][a-z0-9-]{1,40}$`, unique among your live workspaces. Quota enforced (`409`). Plans above the byte limit are `400` before any clone |
| `GET /v1/workspaces` · `GET /v1/workspaces/:id`                                | Owner (or admin). The server's storage path is **never** included                                                                                                                                                                                                       |
| `DELETE /v1/workspaces/:id`                                                    | Snapshots unsaved work first → `{ snapshotId \| null }`                                                                                                                                                                                                                 |
| `GET /:id/stats`                                                               | `repoFiles, repoBytes, localFiles/Bytes, remoteFiles/Bytes, modified, added, deleted, diskWorktreeBytes, diskGitBytes`                                                                                                                                                  |
| `GET /:id/tree?path=`                                                          | Directory entries: `{ name, path, type, state: local\|remote\|modified\|mixed, bytes, files, counts }`                                                                                                                                                                  |
| `POST /:id/expand`                                                             | `{ select[], extraPaths[] }`: downloads exactly the new closure                                                                                                                                                                                                         |
| `POST /:id/extend`                                                             | `{ hours }` (capped by the hard lifetime)                                                                                                                                                                                                                               |
| `GET /:id/changes`                                                             | `{ changed[], overlaps[] }`: your changes and **other developers' live workspaces touching the same files**                                                                                                                                                             |
| `POST /:id/conflicts`                                                          | `{ targetBranch? }` → `{ clean, conflicts[], overlapping[], upstreamSha }` via an in-memory 3-way merge                                                                                                                                                                 |
| `GET /:id/content?path=` · `PUT /:id/content`                                  | Text files ≤ 1 MiB inside the plan. Rejects traversal, `.git`, symlink escapes, remote-only paths                                                                                                                                                                       |
| `POST /:id/snapshots` · `GET /v1/snapshots` · `POST /v1/snapshots/:id/restore` | restore body: `{ name }` → new workspace at the snapshot's base commit                                                                                                                                                                                                  |
| `GET /:id/audit`                                                               | Events about this workspace                                                                                                                                                                                                                                             |

## Builds

|                                                        |                                                                                                                            |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/workspaces/:id/builds`                       | `{ tasks[], scope: affected\|selected }` → `202`; **`503`** unless the server enabled local execution                      |
| `GET /v1/workspaces/:id/builds` · `GET /v1/builds/:id` | `status`, `impacted[]`, `results[]` = `{ project, task, outcome: passed\|failed\|skipped, note, cached, durationMs, log }` |

## Change requests

|                                                    |                                                                                                                                                                                                                      |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/workspaces/:id/change-requests`          | `{ title, description?, message?, targetBranch? }`. Needs **write** on the repo and on every touched project. `409` with the conflicting files if it would not merge cleanly. Re-submitting updates the same request |
| `GET /v1/workspaces/:id/change-requests?refresh=1` | `refresh=1` asks GitHub/GitLab for the live status (`open\|merged\|closed`)                                                                                                                                          |

## Administration

|                                                          |                                                                                                                                                                             |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET/POST /v1/permissions`, `DELETE /v1/permissions/:id` | admin. `{ subjectType: user\|group, subject, resourceType: repository\|project, resource, access: read\|write\|admin }`; project resource is `<repositoryId>:<projectName>` |
| `GET /v1/audit?repositoryId=&actor=&resourceId=&limit=`  | admin                                                                                                                                                                       |
| `POST /v1/admin/expire`                                  | admin: run the expiry sweeper now                                                                                                                                           |
