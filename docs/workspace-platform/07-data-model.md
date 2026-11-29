# 07 Data model

DDL: [`apps/workspace-platform/db/migrations/001_init.sql`](../../apps/workspace-platform/db/migrations/001_init.sql)
(applied by an advisory-locked migration runner, safe from several pods at once). Both the PostgreSQL and the
in-memory stores pass the **same 14-test contract** (`test/store.contract.test.ts`), including the uniqueness rules.

```mermaid
erDiagram
  repositories ||--o{ workspaces : "hosts"
  repositories ||--o{ snapshots : ""
  repositories ||--o{ change_requests : ""
  workspaces ||--o{ build_runs : "runs"
  workspaces ||--o{ change_requests : "produces"
  workspaces ||--o{ snapshots : "saved as"
  repositories ||--o{ permissions : "repository grant"
  repositories ||--o{ audit_log : "about"
  repositories {
    text id PK
    text name UK
    text provider "github|gitlab|local"
    text remote_url "never contains credentials"
    text default_branch
    text project_ref "owner/repo or GitLab path"
    text credential_ref "a secret NAME"
    bigint last_synced_at
    text last_synced_sha
  }
  workspaces {
    text id PK
    text owner_id
    text repository_id FK
    text name "unique per live owner+repo"
    text status "creating|ready|failed|expired|deleted"
    text base_sha "pinned commit"
    text branch UK "ws/user/name-id"
    jsonb selection
    jsonb plan "paths + reasons"
    text dir UK "relative storage dir"
    bigint expires_at
  }
  snapshots { text id PK  text workspace_id  text base_sha  text patch_file  jsonb changed_paths  text reason "manual|expiry|delete" }
  change_requests { text id PK  text external_id  text url  text source_branch  text target_branch  text status "open|merged|closed" }
  build_runs { text id PK  text status  jsonb tasks  jsonb impacted  jsonb results }
  permissions { text id PK  text subject_type "user|group"  text subject  text resource_type "repository|project"  text resource  text access "read|write|admin" }
  audit_log { text id PK  bigint at  text actor  text action  text resource_id  text outcome "success|denied|error"  jsonb detail }
```

## Invariants the database enforces (not just the code)

| Invariant                                                                          | Mechanism                                                                                                                  |
| ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| A developer cannot have two **live** workspaces with the same name in a repository | partial unique index `(owner_id, repository_id, name) WHERE status IN ('creating','ready')`; a deleted name is reusable    |
| A workspace branch / directory is globally unique                                  | `UNIQUE (branch)`, `UNIQUE (dir)`                                                                                          |
| A grant is stored once                                                             | `UNIQUE (subject_type, subject, resource_type, resource)`                                                                  |
| Enumerated states can't drift                                                      | `CHECK` constraints on every status/outcome/access column                                                                  |
| Expiry sweeps and per-repo "who else is working here" are index-only               | partial indexes on live statuses                                                                                           |
| **Audit is append-only**                                                           | the application role should have `INSERT, SELECT` on `audit_log` only (documented in the migration); writes never `UPDATE` |

## Conventions

- Times are **epoch milliseconds (BIGINT)** from the application clock, so tests control time (`ManualClock`).
- Nested data read whole and written once (plan, selection, results) is **JSONB**; anything queried is a column.
- Ids are prefixed (`wsp_`, `rep_`, `snp_`, `chr_`, `bld_`, `aud_`, `prm_`) so logs and audit rows are self-describing.
- Storage paths are stored **relative** (`workspaces/wsp_…`) and resolved under `STORAGE_ROOT`; no absolute path
  from user input is ever stored or returned.
