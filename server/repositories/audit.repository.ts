import type { DbClientLike } from "../db/pool";

export interface AuditEventInput {
  caseId?: string | null;
  ownerId: string | null;
  actorId: string | null;
  actorName: string;
  actorRole: string;
  eventType: string;
  summary: string;
  details?: Record<string, unknown>;
}

export interface AuditEventRow {
  id: string;
  case_id: string | null;
  owner_id: string | null;
  actor_id: string | null;
  actor_name: string;
  actor_role: string;
  event_type: string;
  summary: string;
  details: Record<string, unknown>;
  created_at: string;
}

export async function appendAuditEvent(
  client: DbClientLike,
  input: AuditEventInput,
): Promise<AuditEventRow> {
  const res = await client.query<{
    id: string;
    case_id: string | null;
    owner_id: string | null;
    actor_id: string | null;
    actor_name: string;
    actor_role: string;
    event_type: string;
    summary: string;
    details: Record<string, unknown>;
    created_at: Date | string;
  }>(
    `INSERT INTO public.audit_events (
       case_id, owner_id, actor_id, actor_name, actor_role, event_type, summary, details
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
     RETURNING id, case_id, owner_id, actor_id, actor_name, actor_role, event_type, summary, details, created_at`,
    [
      input.caseId ?? null,
      input.ownerId,
      input.actorId,
      input.actorName,
      input.actorRole,
      input.eventType,
      input.summary,
      JSON.stringify(input.details ?? {}),
    ],
  );
  const row = res.rows[0]!;
  return {
    ...row,
    created_at:
      row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

export async function listAuditEventsForCase(
  client: DbClientLike,
  caseId: string,
  limit = 100,
): Promise<AuditEventRow[]> {
  const boundedLimit = Math.max(1, Math.min(200, limit));
  const res = await client.query<{
    id: string;
    case_id: string | null;
    owner_id: string | null;
    actor_id: string | null;
    actor_name: string;
    actor_role: string;
    event_type: string;
    summary: string;
    details: Record<string, unknown>;
    created_at: Date | string;
  }>(
    `SELECT id, case_id, owner_id, actor_id, actor_name, actor_role, event_type, summary, details, created_at
     FROM public.audit_events
     WHERE case_id = $1
     ORDER BY created_at DESC
     LIMIT $2`,
    [caseId, boundedLimit],
  );
  return res.rows.map((row) => ({
    ...row,
    created_at:
      row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  }));
}
