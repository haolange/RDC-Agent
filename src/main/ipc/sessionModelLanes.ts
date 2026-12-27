import type { SessionModelOverride, SessionRecord } from '@shared/types/session';
import type { ConversationTurnControls } from '@shared/types/modelCapability';

type SessionModelField = 'modelOverride' | 'turnControls' | 'agentId';
export type SessionModelFields = Partial<Pick<SessionRecord, SessionModelField>>;

export interface SessionModelLaneInput {
  modelOverride?: SessionModelOverride | null;
  turnControls?: ConversationTurnControls;
  agentId?: string;
  clientRevision: number;
}

const FIELDS: readonly SessionModelField[] = ['modelOverride', 'turnControls', 'agentId'];

/**
 * Main's ordering of the session model lanes. Each field written via `session:setModelOverride` or `session:setAgentId`
 * (the model override, the turn controls, the session Agent) keeps the newest client revision written for a session;
 * an intent that arrives, or finishes checking, after a newer one was written leaves that field alone. Memory only:
 * revisions come from the renderer's clock and only grow.
 */
export class SessionModelLanes {
  private readonly written = new Map<string, Partial<Record<SessionModelField, number>>>();

  /** The fields of `request` that are newer than what their lane last wrote for the session. */
  newer(sessionId: string, request: SessionModelLaneInput): SessionModelFields {
    const written = this.written.get(sessionId) ?? {};
    const fields: SessionModelFields = {};
    if (request.modelOverride !== undefined && request.clientRevision > (written.modelOverride ?? 0)) {
      fields.modelOverride = request.modelOverride;
    }
    if (request.turnControls !== undefined && request.clientRevision > (written.turnControls ?? 0)) {
      fields.turnControls = request.turnControls;
    }
    if (request.agentId !== undefined && request.clientRevision > (written.agentId ?? 0)) {
      fields.agentId = request.agentId;
    }
    return fields;
  }

  /** Records that `fields` were written at the request's revision. */
  wrote(sessionId: string, clientRevision: number, fields: SessionModelFields): void {
    const written = { ...this.written.get(sessionId) };
    for (const field of FIELDS) if (field in fields) written[field] = clientRevision;
    // Clearing an override also clears its controls in the session store.
    if (fields.modelOverride === null) written.turnControls = Math.max(clientRevision, written.turnControls ?? 0);
    this.written.set(sessionId, written);
  }

  forget(sessionId: string): void {
    this.written.delete(sessionId);
  }
}
