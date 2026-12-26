import { assertServerPermission, type AuthenticatedContext } from "../auth/auth";
import { getDatabasePool, withAuthenticatedTransaction, type DbPoolLike } from "../db/pool";
import type { CaseStatus } from "../../src/lib/meetshield-data";
import { ReviewDecisionInputSchema, enforceRateLimit } from "../../src/lib/security";
import type { ReviewDecisionRecord, ReviewDecisionType } from "../../src/lib/vault-storage";
import type { UserRole } from "../../src/lib/rbac";
import { appendAuditEvent } from "./audit.repository";

export function nextCaseStatusForDecision(decision: ReviewDecisionType): CaseStatus {
  switch (decision) {
    case "APPROVE":
    case "REJECT":
      return "CLOSED";
    case "FLAG":
    case "ESCALATE":
      return "PENDING_REVIEW";
  }
}

export async function listReviewDecisionsForCase(
  ctx: AuthenticatedContext,
  caseId: string,
  pool: DbPoolLike = getDatabasePool(),
): Promise<ReviewDecisionRecord[]> {
  return withAuthenticatedTransaction(
    { userId: ctx.userId, role: ctx.role },
    async (client) => {
      const res = await client.query<{
        id: string;
        decision: ReviewDecisionType;
        comment: string;
        reason_code: string;
        reviewer_id: string;
        reviewer_name: string;
        reviewer_role: UserRole;
        previous_status: CaseStatus;
        next_status: CaseStatus;
        report_sha256: string | null;
        created_at: Date | string;
      }>(
        `SELECT id, decision, comment, reason_code, reviewer_id, reviewer_name,
                reviewer_role, previous_status, next_status, report_sha256, created_at
         FROM public.review_decisions
         WHERE case_id = $1 AND owner_id = $2
         ORDER BY created_at DESC
         LIMIT 100`,
        [caseId, ctx.userId],
      );
      return res.rows.map((r) => ({
        id: r.id,
        decision: r.decision,
        comment: r.comment,
        reasonCode: r.reason_code,
        reviewerId: r.reviewer_id,
        reviewerName: r.reviewer_name,
        reviewerRole: r.reviewer_role,
        previousStatus: r.previous_status,
        nextStatus: r.next_status,
        reportSha256: r.report_sha256,
        createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
      }));
    },
    pool,
  );
}

export async function recordCaseReviewDecision(
  ctx: AuthenticatedContext,
  params: {
    caseId: string;
    decision: ReviewDecisionType;
    comment: string;
    reasonCode: string;
    reportSha256?: string | null | undefined;
  },
  pool: DbPoolLike = getDatabasePool(),
): Promise<ReviewDecisionRecord[]> {
  const parsed = ReviewDecisionInputSchema.parse({
    decision: params.decision,
    comment: params.comment,
    reasonCode: params.reasonCode,
  });

  assertServerPermission(ctx, parsed.decision === "FLAG" ? "review:flag" : "review:decide");
  enforceRateLimit(`pg:review:decide:${ctx.userId}`, 25, 60_000);
  const nextStatus = nextCaseStatusForDecision(parsed.decision);

  await withAuthenticatedTransaction(
    { userId: ctx.userId, role: ctx.role, allowStatusTransition: true },
    async (client) => {
      const caseRes = await client.query<{ id: string; status: CaseStatus }>(
        `SELECT id, status FROM public.cases WHERE id = $1 AND owner_id = $2 FOR UPDATE`,
        [params.caseId, ctx.userId],
      );
      const target = caseRes.rows[0];
      if (!target) {
        throw new Error("Case not found or access denied.");
      }

      await client.query(
        `INSERT INTO public.review_decisions (
           case_id, owner_id, reviewer_id, reviewer_name, reviewer_role,
           decision, comment, reason_code, previous_status, next_status, report_sha256
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          params.caseId,
          ctx.userId,
          ctx.userId,
          ctx.displayName,
          ctx.role,
          parsed.decision,
          parsed.comment,
          parsed.reasonCode,
          target.status,
          nextStatus,
          params.reportSha256 ?? null,
        ],
      );

      await client.query(`UPDATE public.cases SET status = $3 WHERE id = $1 AND owner_id = $2`, [
        params.caseId,
        ctx.userId,
        nextStatus,
      ]);

      await appendAuditEvent(client, {
        caseId: params.caseId,
        ownerId: ctx.userId,
        actorId: ctx.userId,
        actorName: ctx.displayName,
        actorRole: ctx.role,
        eventType: "review.decided",
        summary: `Recorded review decision ${parsed.decision} (${target.status} -> ${nextStatus})`,
        details: {
          decision: parsed.decision,
          reasonCode: parsed.reasonCode,
          previousStatus: target.status,
          nextStatus,
        },
      });
    },
    pool,
  );

  return listReviewDecisionsForCase(ctx, params.caseId, pool);
}
