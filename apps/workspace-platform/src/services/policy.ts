import { AppError, newId } from "@ovw/common";
import type { Access, PermissionRecord, Principal } from "../domain/types.ts";
import type { Store } from "../ports.ts";

const RANK: Record<Access, number> = { read: 1, write: 2, admin: 3 };

/**
 * Authorization decisions. Rules, in order:
 *  1. Role `admin` may do anything.
 *  2. Role `viewer` is read-only everywhere it has a grant; it can never write.
 *  3. Everyone else needs an explicit grant (as a user or via a group) on the repository.
 *  4. A project with ANY project-level grant is RESTRICTED: it additionally requires a grant on
 *     that project. Projects with none inherit the repository grant.
 * Deny-by-default: no grant, no source.
 */
export class PolicyEngine {
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  private subjects(p: Principal): Set<string> {
    return new Set([`user:${p.id}`, ...p.groups.map((g) => `group:${g}`)]);
  }

  private async best(
    p: Principal,
    resourceType: PermissionRecord["resourceType"],
    resource: string,
  ): Promise<Access | null> {
    const mine = this.subjects(p);
    let best: Access | null = null;
    for (const g of await this.store.permissions.list()) {
      if (
        g.resourceType !== resourceType ||
        g.resource !== resource ||
        !mine.has(`${g.subjectType}:${g.subject}`)
      )
        continue;
      if (best === null || RANK[g.access] > RANK[best]) best = g.access;
    }
    return best;
  }

  private satisfies(p: Principal, have: Access | null, need: Access): boolean {
    if (have === null) return false;
    if (
      need !== "read" &&
      p.roles.includes("viewer") &&
      !p.roles.includes("developer") &&
      !p.roles.includes("admin")
    )
      return false;
    return RANK[have] >= RANK[need];
  }

  isAdmin(p: Principal): boolean {
    return p.roles.includes("admin");
  }

  async canAccessRepository(
    p: Principal,
    repositoryId: string,
    need: Access,
  ): Promise<boolean> {
    if (this.isAdmin(p)) return true;
    return this.satisfies(p, await this.best(p, "repository", repositoryId), need);
  }

  async assertRepository(
    p: Principal,
    repositoryId: string,
    need: Access,
  ): Promise<void> {
    if (!(await this.canAccessRepository(p, repositoryId, need))) {
      throw new AppError("FORBIDDEN", `no ${need} access to this repository`);
    }
  }

  /** Subset of `projects` the principal may retrieve source for. */
  async readableProjects(
    p: Principal,
    repositoryId: string,
    projects: string[],
    need: Access = "read",
  ): Promise<Set<string>> {
    if (this.isAdmin(p)) return new Set(projects);
    if (!(await this.canAccessRepository(p, repositoryId, need))) return new Set();
    const grants = (await this.store.permissions.list()).filter(
      (g) => g.resourceType === "project" && g.resource.startsWith(`${repositoryId}:`),
    );
    const restricted = new Set(
      grants.map((g) => g.resource.slice(repositoryId.length + 1)),
    );
    const out = new Set<string>();
    for (const name of projects) {
      if (!restricted.has(name)) out.add(name);
      else if (
        this.satisfies(p, await this.best(p, "project", `${repositoryId}:${name}`), need)
      )
        out.add(name);
    }
    return out;
  }

  async grant(g: Omit<PermissionRecord, "id">): Promise<PermissionRecord> {
    const rec = { id: newId("prm"), ...g };
    await this.store.permissions.insert(rec);
    return rec;
  }
}
