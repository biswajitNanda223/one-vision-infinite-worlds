import { newId } from "@ovw/common";
import type { Clock } from "@ovw/common";
import type { AuditEvent, AuditOutcome } from "../domain/types.ts";
import type { Store } from "../ports.ts";

export interface AuditInput {
  actor: string;
  action: string;
  resourceType: string;
  resourceId: string;
  repositoryId?: string | null;
  outcome?: AuditOutcome;
  detail?: Record<string, unknown>;
}

/**
 * Append-only audit trail. Auditing must never break the request it describes, so a failed write
 * is swallowed (and counted) rather than thrown; the DB role has INSERT only, never UPDATE/DELETE.
 */
export class AuditService {
  failures = 0;
  private readonly store: Store;
  private readonly clock: Clock;

  constructor(store: Store, clock: Clock) {
    this.store = store;
    this.clock = clock;
  }

  async record(e: AuditInput): Promise<void> {
    const event: AuditEvent = {
      id: newId("aud"),
      at: this.clock.now(),
      actor: e.actor,
      action: e.action,
      resourceType: e.resourceType,
      resourceId: e.resourceId,
      repositoryId: e.repositoryId ?? null,
      outcome: e.outcome ?? "success",
      detail: e.detail ?? {},
    };
    try {
      await this.store.audit.append(event);
    } catch {
      this.failures++;
    }
  }
}
