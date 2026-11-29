# 08 Security

## Threat model

| Threat                                    | Who                                      | Primary control                                                                                                                                                   |
| ----------------------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pull source I am not allowed to read      | authenticated dev                        | Authorization **at plan time**: unauthorized paths are never added to the sparse set, so they are never fetched                                                   |
| Steal repository credentials              | dev, or a compromised workspace/frontend | Credentials exist only in server memory, injected **per git command** as an origin-scoped header; never in a workspace, config, argv, API response or the browser |
| Read/modify other developers' work        | dev                                      | Ownership check on every workspace route; foreign ids are **404** (no probing)                                                                                    |
| Escape the workspace through the file API | dev                                      | lexical + `realpath` checks, no `.git`, no symlink following outside the root                                                                                     |
| Forge identity or escalate role           | anyone                                   | Server-side OIDC verification; roles come from **IdP groups only**; a `roles: ["admin"]` claim is ignored (tested)                                                |
| Run arbitrary code on the platform        | dev                                      | Builds are **off by default**; minimal env; process-group kill; **sandbox required in production** (see below)                                                    |
| Option injection into git                 | dev                                      | Refs/paths validated; argv arrays, never a shell; `--` separators                                                                                                 |
| Tamper with the audit trail               | insider                                  | Append-only table; DB role without UPDATE/DELETE                                                                                                                  |

## Authentication

`OidcTokenVerifier` (library `jose`): signature against the issuer's **rotating JWKS**, `iss`, `aud`, `exp`;
algorithms pinned to `RS256/ES256/PS256/EdDSA` (so `none` and HS-with-public-key confusion are impossible).
Every failure returns the same generic `401` (no oracle for _why_). Tested with real generated keys: wrong
key, expired, wrong issuer, wrong audience, `alg:none`, garbage, empty.

`DevTokenVerifier` accepts forgeable `dev:` tokens. `main.ts` **refuses to start** with it when
`NODE_ENV=production`, and also refuses the in-memory store in production.

## Authorization

Deny by default. Order of evaluation (`services/policy.ts`):

1. role `admin`: everything.
2. role `viewer`: read only, never write.
3. otherwise an explicit **grant** on the repository, to the user or one of their groups. `read` retrieves
   source; `write` is required to submit changes.
4. **Project-level restriction:** a project with _any_ project-level grant is restricted: you additionally need
   a grant on that project. Projects with none inherit the repository grant.

Enforcement points: list/plan/create/expand (read), **submit** (write on the repository **and on every
project the change touches**), file read/write (workspace ownership + plan membership). Consequences, all tested:

- an unreadable **root** or **manual path** → `403` + audited denial;
- an unreadable **dependency** is dropped with a warning, **its source is never downloaded**;
- restricted projects are absent from project lists (callers can't enumerate what they can't read);
- `denied_paths` (secrets) are removed from every plan and unreadable through the file API.

## Git credentials

```text
server memory ──► env of ONE git child process:
                  GIT_CONFIG_COUNT=1
                  GIT_CONFIG_KEY_0   = http.<remote origin>/.extraheader     ← scoped to that origin
                  GIT_CONFIG_VALUE_0 = Authorization: Basic …
                  GIT_CONFIG_GLOBAL=/dev/null  GIT_TERMINAL_PROMPT=0
```

- Never written to `.git/config` (the remote URL is stored **without** credentials; `remoteUrl` containing
  credentials is rejected at registration).
- Never on the command line (invisible to `ps`), never logged (error messages carry git's stderr tail only).
- Scoped to the remote's origin so a redirect to another host does not receive it.
- Verified against a **real authenticated smart-HTTP git server**: anonymous clone fails (401), the token is
  sent on every authenticated request, and the token is absent from the mirror and workspace configs.
- Sources: `REPO_TOKEN_<NAME>` env or a file in `SECRETS_DIR` (a mounted Kubernetes Secret). `credentialRef` is a
  _name_; the API never returns it.

## Secrets and the frontend

The browser holds one thing: its **OIDC access token**. It never receives a repository token, a storage path,
a credential reference or another user's data. Browser storage uses `sessionStorage` (cleared with the tab),
and the dashboard sends the token only to its own origin.

## Audit

Every state change and every denial: `repository.register`, `plan.resolve` (denied), `workspace.create/expand/
write/snapshot/delete/expire/conflict-check`, `build.start`, `change-request.create/update/submit` (denied),
`permission.grant/revoke`. Fields: actor, action, resource, repository, outcome, detail. Query: `GET /v1/audit`
(admin) and `GET /v1/workspaces/:id/audit` (owner). A failed audit write never fails the request; it increments
`audit_write_failures_total`: **alert on it**.

## Known gaps (not safe to ignore)

1. **Build execution is not sandboxed.** Do not enable `ALLOW_LOCAL_EXECUTION` for untrusted users. Implement a
   container/Job `CommandRunner` first. A build command can read the workspace and use the network.
2. **File API writes are logged, not size-quota'd per user** beyond the 1 MiB per-file cap and workspace byte limit.
3. **No rate limiting** on the API; put it behind a gateway.
4. **Mirrors contain the whole repository**, including restricted projects. The mirror directory must be
   readable only by the service account; authorization is enforced by the API, not by filesystem permissions.
5. **Cross-workspace overlap** exposes the other owner's id and workspace name to a developer who edits the same
   file. That is intentional (to coordinate) but is information disclosure; make it opt-in if that is a concern.
6. **Dev tokens** exist for local use. Remove `DevTokenVerifier` from production images if you want it unreachable.
