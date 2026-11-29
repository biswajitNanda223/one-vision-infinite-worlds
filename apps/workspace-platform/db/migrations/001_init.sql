-- Workspace platform schema. Applied by db/migrate.ts.
-- Principles: ids are text with a type prefix; times are epoch milliseconds (BIGINT) so the
-- application clock is the single time source; nested, rarely-queried structures are JSONB.

CREATE TABLE repositories (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL UNIQUE,
  provider         TEXT NOT NULL CHECK (provider IN ('github','gitlab','local')),
  remote_url       TEXT NOT NULL,              -- NEVER contains credentials
  default_branch   TEXT NOT NULL,
  project_ref      TEXT NOT NULL,              -- GitLab project id/path or GitHub owner/repo
  credential_ref   TEXT,                       -- name of a secret, not the secret
  last_synced_at   BIGINT,
  last_synced_sha  TEXT,
  created_at       BIGINT NOT NULL
);

CREATE TABLE workspaces (
  id              TEXT PRIMARY KEY,
  owner_id        TEXT NOT NULL,
  repository_id   TEXT NOT NULL REFERENCES repositories(id),
  name            TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('creating','ready','failed','expired','deleted')),
  base_ref        TEXT NOT NULL,
  base_sha        TEXT NOT NULL,
  branch          TEXT NOT NULL UNIQUE,
  selection       JSONB NOT NULL,
  plan            JSONB NOT NULL,
  dir             TEXT NOT NULL UNIQUE,
  error           TEXT,
  created_at      BIGINT NOT NULL,
  updated_at      BIGINT NOT NULL,
  last_active_at  BIGINT NOT NULL,
  expires_at      BIGINT NOT NULL
);
-- A developer cannot have two LIVE workspaces with the same name in one repository.
CREATE UNIQUE INDEX workspaces_live_name_idx ON workspaces (owner_id, repository_id, name)
  WHERE status IN ('creating','ready');
CREATE INDEX workspaces_owner_idx ON workspaces (owner_id, created_at DESC);
CREATE INDEX workspaces_repo_active_idx ON workspaces (repository_id) WHERE status IN ('creating','ready');
CREATE INDEX workspaces_expiry_idx ON workspaces (expires_at) WHERE status IN ('creating','ready');

CREATE TABLE snapshots (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT NOT NULL,
  repository_id  TEXT NOT NULL REFERENCES repositories(id),
  owner_id       TEXT NOT NULL,
  base_sha       TEXT NOT NULL,
  selection      JSONB NOT NULL,
  patch_file     TEXT NOT NULL,
  changed_paths  JSONB NOT NULL,
  reason         TEXT NOT NULL CHECK (reason IN ('manual','expiry','delete')),
  created_at     BIGINT NOT NULL
);
CREATE INDEX snapshots_owner_idx ON snapshots (owner_id, created_at DESC);
CREATE INDEX snapshots_workspace_idx ON snapshots (workspace_id);

CREATE TABLE change_requests (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT NOT NULL,
  repository_id  TEXT NOT NULL REFERENCES repositories(id),
  external_id    TEXT NOT NULL,
  url            TEXT NOT NULL,
  title          TEXT NOT NULL,
  source_branch  TEXT NOT NULL,
  target_branch  TEXT NOT NULL,
  head_sha       TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('open','merged','closed')),
  created_by     TEXT NOT NULL,
  created_at     BIGINT NOT NULL,
  updated_at     BIGINT NOT NULL
);
CREATE INDEX change_requests_workspace_idx ON change_requests (workspace_id);

CREATE TABLE build_runs (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL,
  created_by    TEXT NOT NULL,
  tasks         JSONB NOT NULL,
  scope         TEXT NOT NULL CHECK (scope IN ('affected','selected')),
  status        TEXT NOT NULL CHECK (status IN ('queued','running','passed','failed')),
  impacted      JSONB NOT NULL,
  results       JSONB NOT NULL,
  created_at    BIGINT NOT NULL,
  finished_at   BIGINT
);
CREATE INDEX build_runs_workspace_idx ON build_runs (workspace_id, created_at DESC);

-- Repository-level and project-level grants. A project with ANY project-level row is
-- "restricted": only subjects with a matching row (or admins) may retrieve its source.
CREATE TABLE permissions (
  id             TEXT PRIMARY KEY,
  subject_type   TEXT NOT NULL CHECK (subject_type IN ('user','group')),
  subject        TEXT NOT NULL,
  resource_type  TEXT NOT NULL CHECK (resource_type IN ('repository','project')),
  resource       TEXT NOT NULL,
  access         TEXT NOT NULL CHECK (access IN ('read','write','admin')),
  UNIQUE (subject_type, subject, resource_type, resource)
);
CREATE INDEX permissions_resource_idx ON permissions (resource_type, resource);

-- Append-only. Application role should have INSERT and SELECT only (no UPDATE/DELETE).
CREATE TABLE audit_log (
  id             TEXT PRIMARY KEY,
  at             BIGINT NOT NULL,
  actor          TEXT NOT NULL,
  action         TEXT NOT NULL,
  resource_type  TEXT NOT NULL,
  resource_id    TEXT NOT NULL,
  repository_id  TEXT,
  outcome        TEXT NOT NULL CHECK (outcome IN ('success','denied','error')),
  detail         JSONB NOT NULL
);
CREATE INDEX audit_repo_idx ON audit_log (repository_id, at DESC);
CREATE INDEX audit_actor_idx ON audit_log (actor, at DESC);
CREATE INDEX audit_resource_idx ON audit_log (resource_id, at DESC);
