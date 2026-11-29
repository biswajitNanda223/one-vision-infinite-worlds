# 09 Deployment and operations

## Images

One `Dockerfile` builds any app (`--build-arg APP=...`): multi-stage, **production dependencies only**, runs as
the non-root `node` user, `SIGTERM` reaches the process (exec form) so shutdown is graceful.

```bash
docker build --build-arg APP=workspace-platform --build-arg APT_PACKAGES=git -t ovw-workspace-platform .
docker build -f Dockerfile.web --build-arg APP=workspace-dashboard -t ovw-workspace-dashboard .
docker compose up --build            # postgres + platform + dashboard (see docker-compose.yml)
```

The platform image needs `git >= 2.38` (for `merge-tree --write-tree`): pass `--build-arg APT_PACKAGES=git` (compose and CI do). **The images and `docker compose` could not be built in the authoring sandbox (no Docker daemon); the install/run steps they contain were replayed natively. Treat the first `docker build` as untested.** The nginx templates (`apps/*-web/nginx.conf.template`) have likewise not been run.

## Configuration (environment)

| Variable                                              | Default      | Meaning                                                                                                                               |
| ----------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `STORAGE_ROOT`                                        | **required** | mirrors, workspaces, snapshots, cache                                                                                                 |
| `DATABASE_URL`                                        | none         | PostgreSQL; **required in production**                                                                                                |
| `OIDC_ISSUER`, `OIDC_AUDIENCE`                        | none         | **required in production**. Optional `OIDC_JWKS_URI`, `OIDC_GROUPS_CLAIM`, `OIDC_ADMIN_GROUPS`, `OIDC_DEVELOPER_GROUPS` (comma lists) |
| `REPO_TOKEN_<NAME>` / `SECRETS_DIR`                   | none         | repository tokens, by `credentialRef`                                                                                                 |
| `WORKSPACE_TTL_HOURS` / `WORKSPACE_MAX_LIFETIME_DAYS` | 168 / 30     | rolling TTL and hard cap                                                                                                              |
| `MAX_WORKSPACES_PER_USER`, `MAX_WORKSPACE_MB`         | 5, 2048      | quotas                                                                                                                                |
| `ALLOW_LOCAL_EXECUTION`                               | `false`      | enable builds (**unsandboxed**)                                                                                                       |
| `BUILD_CONCURRENCY`, `BUILD_TIMEOUT_SECONDS`          | 4, 600       |                                                                                                                                       |
| `MIRROR_MAX_AGE_SECONDS`                              | 60           | re-sync a mirror older than this before planning                                                                                      |
| `RUN_MIGRATIONS`                                      | `true`       | set `false` to run `npm run migrate` as a separate job                                                                                |

## Kubernetes

A **StatefulSet** (stable pod identity + a PVC per pod) because workspaces live on local disk:

```yaml
apiVersion: apps/v1
kind: StatefulSet
metadata: { name: workspace-platform }
spec:
  serviceName: workspace-platform
  replicas: 1 # >1 requires workspace affinity (see "Scaling" below)
  selector: { matchLabels: { app: workspace-platform } }
  template:
    metadata: { labels: { app: workspace-platform } }
    spec:
      securityContext: { runAsNonRoot: true, fsGroup: 1000 }
      containers:
        - name: api
          image: registry.example.com/ovw-workspace-platform:1.0.0
          ports: [{ containerPort: 3000 }]
          env:
            - { name: STORAGE_ROOT, value: /data }
            - { name: OIDC_ISSUER, value: https://sso.example.com }
            - { name: OIDC_AUDIENCE, value: workspace-platform }
            - { name: SECRETS_DIR, value: /run/secrets/repos }
            - {
                name: DATABASE_URL,
                valueFrom: { secretKeyRef: { name: platform-db, key: url } },
              }
          readinessProbe: { httpGet: { path: /ready, port: 3000 } }
          livenessProbe: { httpGet: { path: /health, port: 3000 } }
          resources: { requests: { cpu: "1", memory: 1Gi }, limits: { memory: 4Gi } }
          volumeMounts:
            - { name: data, mountPath: /data }
            - { name: repo-tokens, mountPath: /run/secrets/repos, readOnly: true }
      terminationGracePeriodSeconds: 120 # let provisioning/builds finish on SIGTERM
      volumes:
        - { name: repo-tokens, secret: { secretName: repo-tokens } }
  volumeClaimTemplates:
    - metadata: { name: data }
      spec: { accessModes: [ReadWriteOnce], resources: { requests: { storage: 500Gi } } }
```

Put an Ingress with TLS and rate limiting in front. Add a `NetworkPolicy` allowing egress only to the code
host, the IdP and PostgreSQL.

### Scaling

- **Vertical first.** The work is git subprocesses and disk; one node handles many developers.
- **Several nodes:** pin each workspace to a node (store `node` on the record, route by it) because the working
  copy is local, and shard _repositories_ across nodes so each holds only its mirrors. Replace the per-process
  `KeyedMutex` with PostgreSQL advisory locks at that point. Shared state already lives in PostgreSQL.
- **Capacity planning:** mirror = repository size; workspace ≈ plan size + `.git` metadata (measured 1.2 MB +
  3.4 MB for a service in a 176 MB repo); snapshots are patches (small). Alert on disk > 80%.

## GitLab CI/CD

`.gitlab-ci.yml` at the repository root: **typecheck + lint + tests** with real PostgreSQL and Redis services
(the same contract suites that run locally), a **boundary/policy check**, and **image builds** on the default
branch. Pushed _workspace_ branches (`ws/<user>/<name>-<id>`) run the consumer repository's pipeline, which is
where "impacted but not in the workspace" projects get built.

## Observability

- **Logs:** one JSON object per line (`level, ts, msg, service, ...`), including per-request `method, path, status, ms`.
- **Metrics:** `/metrics` (counters above). Recommended alerts: `audit_write_failures_total > 0`,
  readiness failing, disk usage, and a rise in `workspaces` stuck in `creating`.
- **Audit:** query `GET /v1/audit`; ship the table to your SIEM.

## Backup and recovery

PostgreSQL backups cover metadata and audit. Workspaces and mirrors are **recreatable**: a mirror is a `git
clone`, a workspace is `plan + base commit`, and unsaved work is in snapshot patches (back up
`STORAGE_ROOT/snapshots` or move them to object storage). Losing a node loses only unsnapshotted edits.

## Operations runbook

| Symptom                    | Likely cause                                 | Action                                                             |
| -------------------------- | -------------------------------------------- | ------------------------------------------------------------------ |
| Workspace stuck `creating` | crash mid-provision                          | the expiry sweeper removes it; or `DELETE` it                      |
| Plans slow (seconds)       | mirror missing blobs (blobless) or huge repo | confirm the mirror is a full clone; check `blobSizes` cache        |
| `401` everywhere           | IdP key rotation / clock skew                | JWKS refreshes automatically; check `OIDC_AUDIENCE` and node clock |
| Submit returns `409`       | genuine conflict                             | `POST /:id/conflicts`, resolve in the workspace, resubmit          |
| Disk filling               | many workspaces / large mirrors              | lower TTL/quota; `POST /v1/admin/expire`; check snapshot growth    |
