import { assertServerPermission, type AuthenticatedContext } from "../auth/auth";
import { getDatabasePool, withAuthenticatedTransaction, type DbPoolLike } from "../db/pool";
import type {
  CaseStatus,
  CaseStatusFilter,
  CaseRecord,
  CaseActivityRecord,
} from "../../src/lib/meetshield-data";
import { CaseInputSchema, enforceRateLimit } from "../../src/lib/security";
import { appendAuditEvent, listAuditEventsForCase } from "./audit.repository";
import { ensureAndGetProfile } from "./profiles.repository";

const PAGE_SIZE = 12;

function toCaseRecord(row: {
  id: string;
  owner_id: string;
  title: string;
  source_context: string;
  status: string;
  created_at: Date | string;
  updated_at: Date | string;
}): CaseRecord {
  return {
    id: row.id,
    owner_id: row.owner_id,
    title: row.title,
    source_context: row.source_context,
    status: row.status as CaseStatus,
    created_at:
      row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updated_at:
      row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  };
}

export async function getDashboardSummary(
  ctx: AuthenticatedContext,
  pool: DbPoolLike = getDatabasePool(),
): Promise<{
  total: number;
  open: number;
  pendingReview: number;
  closed: number;
  recentCases: CaseRecord[];
}> {
  return withAuthenticatedTransaction(
    { userId: ctx.userId, role: ctx.role },
    async (client) => {
      const countsRes = await client.query<{
        total: string | number;
        open_count: string | number;
        pending_count: string | number;
        closed_count: string | number;
      }>(
        `SELECT
           COUNT(*)::int AS total,
           COUNT(*) FILTER (WHERE status = 'OPEN')::int AS open_count,
           COUNT(*) FILTER (WHERE status = 'PENDING_REVIEW')::int AS pending_count,
           COUNT(*) FILTER (WHERE status = 'CLOSED')::int AS closed_count
         FROM public.cases
         WHERE owner_id = $1`,
        [ctx.userId],
      );
      const recentRes = await client.query<{
        id: string;
        owner_id: string;
        title: string;
        source_context: string;
        status: string;
        created_at: Date | string;
        updated_at: Date | string;
      }>(
        `SELECT id, owner_id, title, source_context, status, created_at, updated_at
         FROM public.cases
         WHERE owner_id = $1
         ORDER BY updated_at DESC
         LIMIT 7`,
        [ctx.userId],
      );
      const c = countsRes.rows[0];
      return {
        total: Number(c?.total ?? 0),
        open: Number(c?.open_count ?? 0),
        pendingReview: Number(c?.pending_count ?? 0),
        closed: Number(c?.closed_count ?? 0),
        recentCases: recentRes.rows.map(toCaseRecord),
      };
    },
    pool,
  );
}

export async function listOwnedCases(
  ctx: AuthenticatedContext,
  filters: { page: number; search: string; status: CaseStatusFilter },
  pool: DbPoolLike = getDatabasePool(),
): Promise<{ rows: CaseRecord[]; count: number; pageSize: number }> {
  const safePage = Math.max(0, Math.floor(filters.page || 0));
  const offset = safePage * PAGE_SIZE;
  const search = filters.search.trim();

  return withAuthenticatedTransaction(
    { userId: ctx.userId, role: ctx.role },
    async (client) => {
      const conditions: string[] = [`owner_id = $1`];
      const params: unknown[] = [ctx.userId];
      if (filters.status !== "ALL") {
        params.push(filters.status);
        conditions.push(`status = $${params.length}`);
      }
      if (search) {
        const normalizedRef = search.replace(/^MS-/i, "");
        params.push(`%${search}%`, `%${normalizedRef}%`);
        conditions.push(`(title ILIKE $${params.length - 1} OR id::text ILIKE $${params.length})`);
      }
      const whereSql = conditions.join(" AND ");

      const countRes = await client.query<{ total: string | number }>(
        `SELECT COUNT(*)::int AS total FROM public.cases WHERE ${whereSql}`,
        params,
      );
      const listParams = [...params, PAGE_SIZE, offset];
      const rowsRes = await client.query<{
        id: string;
        owner_id: string;
        title: string;
        source_context: string;
        status: string;
        created_at: Date | string;
        updated_at: Date | string;
      }>(
        `SELECT id, owner_id, title, source_context, status, created_at, updated_at
         FROM public.cases
         WHERE ${whereSql}
         ORDER BY updated_at DESC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        listParams,
      );

      return {
        rows: rowsRes.rows.map(toCaseRecord),
        count: Number(countRes.rows[0]?.total ?? 0),
        pageSize: PAGE_SIZE,
      };
    },
    pool,
  );
}

export async function getOwnedCaseDetail(
  ctx: AuthenticatedContext,
  caseId: string,
  pool: DbPoolLike = getDatabasePool(),
): Promise<{ record: CaseRecord; activity: CaseActivityRecord[] } | null> {
  return withAuthenticatedTransaction(
    { userId: ctx.userId, role: ctx.role },
    async (client) => {
      const caseRes = await client.query<{
        id: string;
        owner_id: string;
        title: string;
        source_context: string;
        status: string;
        created_at: Date | string;
        updated_at: Date | string;
      }>(
        `SELECT id, owner_id, title, source_context, status, created_at, updated_at
         FROM public.cases
         WHERE id = $1 AND owner_id = $2`,
        [caseId, ctx.userId],
      );
      const row = caseRes.rows[0];
      if (!row) return null;

      const auditRows = await listAuditEventsForCase(client, caseId, 100);
      const activity: CaseActivityRecord[] = auditRows.map((entry) => ({
        id: entry.id,
        case_id: entry.case_id ?? caseId,
        actor_id: entry.actor_id,
        event_type:
          entry.event_type === "case.created" ? "case.created" : ("case.updated" as const),
        details: {
          ...entry.details,
          original_event_type: entry.event_type,
          summary: entry.summary,
          actor_name: entry.actor_name,
          actor_role: entry.actor_role,
        },
        created_at: entry.created_at,
      }));
      return { record: toCaseRecord(row), activity };
    },
    pool,
  );
}

export async function createOwnedCase(
  ctx: AuthenticatedContext,
  input: { title: string; sourceContext: string },
  pool: DbPoolLike = getDatabasePool(),
): Promise<CaseRecord> {
  assertServerPermission(ctx, "case:create");
  enforceRateLimit(`pg:case:create:${ctx.userId}`, 20, 60_000);
  const parsed = CaseInputSchema.parse(input);
  await ensureAndGetProfile(ctx, pool);

  return withAuthenticatedTransaction(
    { userId: ctx.userId, role: ctx.role },
    async (client) => {
      const res = await client.query<{
        id: string;
        owner_id: string;
        title: string;
        source_context: string;
        status: string;
        created_at: Date | string;
        updated_at: Date | string;
      }>(
        `INSERT INTO public.cases (owner_id, title, source_context, status)
         VALUES ($1, $2, $3, 'OPEN')
         RETURNING id, owner_id, title, source_context, status, created_at, updated_at`,
        [ctx.userId, parsed.title, parsed.sourceContext],
      );
      const created = toCaseRecord(res.rows[0]!);
      await client.query(
        `INSERT INTO public.retention_policies (case_id, owner_id, policy, legal_hold_reason, updated_by)
         VALUES ($1, $2, 'ZERO_RETENTION', '', $2)
         ON CONFLICT (case_id) DO NOTHING`,
        [created.id, ctx.userId],
      );
      await appendAuditEvent(client, {
        caseId: created.id,
        ownerId: ctx.userId,
        actorId: ctx.userId,
        actorName: ctx.displayName,
        actorRole: ctx.role,
        eventType: "case.created",
        summary: `Created case "${created.title}"`,
        details: { status: created.status },
      });
      return created;
    },
    pool,
  );
}

export async function updateOwnedCaseDetails(
  ctx: AuthenticatedContext,
  caseId: string,
  changes: { title?: string | undefined; source_context?: string | undefined },
  pool: DbPoolLike = getDatabasePool(),
): Promise<CaseRecord> {
  assertServerPermission(ctx, "case:edit");
  enforceRateLimit(`pg:case:update:${ctx.userId}`, 40, 60_000);

  return withAuthenticatedTransaction(
    { userId: ctx.userId, role: ctx.role },
    async (client) => {
      const existing = await client.query<{
        id: string;
        title: string;
        source_context: string;
      }>(`SELECT id, title, source_context FROM public.cases WHERE id = $1 AND owner_id = $2`, [
        caseId,
        ctx.userId,
      ]);
      if (!existing.rows[0]) {
        throw new Error("Case not found or access denied.");
      }
      const nextParsed = CaseInputSchema.parse({
        title: changes.title ?? existing.rows[0].title,
        sourceContext: changes.source_context ?? existing.rows[0].source_context,
      });

      const res = await client.query<{
        id: string;
        owner_id: string;
        title: string;
        source_context: string;
        status: string;
        created_at: Date | string;
        updated_at: Date | string;
      }>(
        `UPDATE public.cases
         SET title = $3, source_context = $4
         WHERE id = $1 AND owner_id = $2
         RETURNING id, owner_id, title, source_context, status, created_at, updated_at`,
        [caseId, ctx.userId, nextParsed.title, nextParsed.sourceContext],
      );
      const updated = toCaseRecord(res.rows[0]!);
      await appendAuditEvent(client, {
        caseId: updated.id,
        ownerId: ctx.userId,
        actorId: ctx.userId,
        actorName: ctx.displayName,
        actorRole: ctx.role,
        eventType: "case.updated",
        summary: "Updated case metadata details",
        details: {
          title_changed: nextParsed.title !== existing.rows[0].title,
          source_context_changed: nextParsed.sourceContext !== existing.rows[0].source_context,
        },
      });
      return updated;
    },
    pool,
  );
}
