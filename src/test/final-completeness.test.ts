// @vitest-environment node
import http from "node:http";
import net from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  buildChallengeCaptureMetadata,
  ChallengeReplayError,
  ChallengeReplayGuard,
  createChallengePrompt,
  isChallengePromptActive,
} from "@/lib/challenge-capture";
import {
  createMeetShieldAuth,
  resetCachedAuth,
  type AuthenticatedContext,
} from "../../server/auth/auth";
import {
  EmailTransportUnavailableError,
  getEmailTransport,
  getMemoryEmailOutbox,
  isEmailTransportConfigured,
  resetMemoryEmailOutbox,
} from "../../server/auth/email-transport";
import { applyMigrations } from "../../server/db/migrator";
import type { DbClientLike, DbPoolLike } from "../../server/db/pool";
import { createOwnedCase } from "../../server/repositories/cases.repository";
import {
  readOwnedPrivateArtifact,
  retainExplicitMediaArtifact,
  updateCaseRetentionPolicy,
} from "../../server/repositories/retention.repository";
import { enqueueBackgroundJob, processNextBackgroundJob } from "../../server/jobs/job-queue";
import {
  MAX_PG_ARTIFACT_BYTES,
  PostgresByteaStorageAdapter,
} from "../../server/storage/private-storage";

function createPglitePool(pg: PGlite): DbPoolLike {
  let queue: Promise<void> = Promise.resolve();
  const run = async (
    sqlText: string | { text: string; values?: unknown[] },
    params?: readonly unknown[],
  ) => {
    const text = typeof sqlText === "string" ? sqlText : sqlText.text;
    const values = typeof sqlText === "string" ? params : (sqlText.values ?? params);
    const res = await pg.query(text, values ? [...values] : undefined);
    return { rows: res.rows as never[], rowCount: res.affectedRows ?? res.rows.length };
  };
  return {
    query: run as DbPoolLike["query"],
    exec: (sql: string) => pg.exec(sql),
    async connect() {
      let release!: () => void;
      const wait = queue;
      queue = new Promise<void>((resolve) => {
        release = resolve;
      });
      await wait;
      let done = false;
      return {
        query: run as DbClientLike["query"],
        exec: (sql: string) => pg.exec(sql),
        release() {
          if (!done) {
            done = true;
            release();
          }
        },
      };
    },
    async end() {
      await pg.close();
    },
  };
}

describe("Final completeness: email recovery, SMTP/webhook, PostgreSQL bytea storage & challenge binding", () => {
  let tmpDir: string;
  let pg: PGlite;
  let pool: DbPoolLike;

  beforeAll(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "meetshield-final-"));
    pg = new PGlite();
    pool = createPglitePool(pg);
    await applyMigrations(pool);
  }, 45_000);

  afterAll(async () => {
    delete process.env["MEETSHIELD_EMAIL_TRANSPORT"];
    delete process.env["MEETSHIELD_EMAIL_WEBHOOK_URL"];
    delete process.env["MEETSHIELD_EMAIL_WEBHOOK_TOKEN"];
    delete process.env["MEETSHIELD_SMTP_HOST"];
    delete process.env["MEETSHIELD_SMTP_PORT"];
    resetMemoryEmailOutbox();
    resetCachedAuth();
    await pool.end();
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("enforces unconfigured email transport failure, webhook bearer delivery, and real TCP SMTP delivery", async () => {
    delete process.env["MEETSHIELD_EMAIL_TRANSPORT"];
    expect(isEmailTransportConfigured()).toBe(false);
    await expect(
      getEmailTransport().send({
        to: "a@example.com",
        subject: "Test",
        text: "Hello",
        category: "test",
      }),
    ).rejects.toThrow(EmailTransportUnavailableError);

    // Memory transport must refuse production.
    const prevNodeEnv = process.env["NODE_ENV"];
    process.env["NODE_ENV"] = "production";
    process.env["MEETSHIELD_EMAIL_TRANSPORT"] = "memory";
    expect(isEmailTransportConfigured()).toBe(false);
    expect(getEmailTransport().isConfigured).toBe(false);
    process.env["NODE_ENV"] = prevNodeEnv;

    // Real HTTP webhook transport check.
    let webhookPayload: Record<string, unknown> | null = null;
    let webhookAuth = "";
    const webhookServer = http.createServer((req, res) => {
      webhookAuth = String(req.headers.authorization ?? "");
      const bodyChunks: Buffer[] = [];
      req.on("data", (c: Buffer) => bodyChunks.push(c));
      req.on("end", () => {
        webhookPayload = JSON.parse(Buffer.concat(bodyChunks).toString("utf8")) as Record<
          string,
          unknown
        >;
        res.writeHead(202, { "content-type": "application/json" });
        res.end('{"accepted":true}');
      });
    });
    await new Promise<void>((r) => webhookServer.listen(0, "127.0.0.1", r));
    const whPort = (webhookServer.address() as net.AddressInfo).port;
    process.env["MEETSHIELD_EMAIL_TRANSPORT"] = "webhook";
    process.env["MEETSHIELD_EMAIL_WEBHOOK_URL"] = `http://127.0.0.1:${whPort}/send`;
    process.env["MEETSHIELD_EMAIL_WEBHOOK_TOKEN"] = "secret-hook-token";
    expect(isEmailTransportConfigured()).toBe(true);
    await getEmailTransport().send({
      to: "user@example.com",
      subject: "Reset\r\nInjected: bad",
      text: "Body line",
      category: "password_reset",
    });
    await new Promise<void>((r) => webhookServer.close(() => r()));
    expect(webhookAuth).toBe("Bearer secret-hook-token");
    expect((webhookPayload as { subject?: string } | null)?.subject).toBe("Reset Injected: bad");

    // Real TCP SMTP loopback server check.
    let receivedData = "";
    const smtpServer = net.createServer((sock) => {
      sock.write("220 test.smtp ready\r\n");
      let inData = false;
      let buf = "";
      sock.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        if (inData) {
          if (buf.includes("\r\n.\r\n")) {
            receivedData = buf;
            inData = false;
            buf = "";
            sock.write("250 OK queued\r\n");
          }
          return;
        }
        while (buf.includes("\r\n")) {
          const idx = buf.indexOf("\r\n");
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (line.startsWith("EHLO")) sock.write("250-test.smtp\r\n250 OK\r\n");
          else if (line.startsWith("MAIL FROM") || line.startsWith("RCPT TO"))
            sock.write("250 OK\r\n");
          else if (line === "DATA") {
            inData = true;
            sock.write("354 End data with <CR><LF>.<CR><LF>\r\n");
          } else if (line === "QUIT") sock.write("221 Bye\r\n");
        }
      });
    });
    await new Promise<void>((r) => smtpServer.listen(0, "127.0.0.1", r));
    const smtpPort = (smtpServer.address() as net.AddressInfo).port;
    process.env["MEETSHIELD_EMAIL_TRANSPORT"] = "smtp";
    process.env["MEETSHIELD_SMTP_HOST"] = "127.0.0.1";
    process.env["MEETSHIELD_SMTP_PORT"] = String(smtpPort);
    process.env["MEETSHIELD_SMTP_SECURE"] = "false";
    await getEmailTransport().send({
      to: "smtp@example.com",
      subject: "SMTP Test",
      text: "Line 1\n.DotPrefixedLine",
      category: "password_reset",
    });
    await new Promise<void>((r) => smtpServer.close(() => r()));
    expect(receivedData).toContain("Subject: SMTP Test");
    expect(receivedData).toContain("..DotPrefixedLine");
  });

  it("completes Better Auth password reset end-to-end with single-use token and session revocation", async () => {
    resetMemoryEmailOutbox();
    process.env["MEETSHIELD_EMAIL_TRANSPORT"] = "memory";
    const auth = createMeetShieldAuth(pool);

    const signup = await auth.api.signUpEmail({
      body: {
        name: "Recovery User",
        email: "recovery@meetshield.test",
        password: "InitialPassword!1",
      },
      asResponse: true,
    });
    expect(signup.status).toBe(200);
    const oldCookie = (signup.headers.getSetCookie?.() ?? [])
      .map((c) => c.split(";")[0])
      .join("; ");

    // Trigger Better Auth password reset email.
    const reqRes = await auth.handler(
      new Request("http://127.0.0.1:3000/api/auth/request-password-reset", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://127.0.0.1:3000" },
        body: JSON.stringify({
          email: "recovery@meetshield.test",
          redirectTo: "http://127.0.0.1:3000/reset-password",
        }),
      }),
    );
    expect(reqRes.status).toBe(200);

    const outbox = getMemoryEmailOutbox();
    expect(outbox).toHaveLength(1);
    const match = outbox[0]!.text.match(/https?:\/\/[^\s]+/);
    expect(match).toBeTruthy();
    const emailedUrl = new URL(match![0]!);
    // Better Auth sends GET /api/auth/reset-password/<token>?callbackURL=... which validates & redirects to /reset-password?token=...
    const redirectRes = await auth.handler(
      new Request(emailedUrl.toString(), { method: "GET", redirect: "manual" }),
    );
    expect([302, 303, 307]).toContain(redirectRes.status);
    const location = redirectRes.headers.get("location");
    expect(location).toBeTruthy();
    const resetLink = new URL(location!, "http://127.0.0.1:3000");
    const token = resetLink.searchParams.get("token");
    expect(token).toBeTruthy();

    // Submit new password using single-use token.
    const resetRes = await auth.handler(
      new Request("http://127.0.0.1:3000/api/auth/reset-password", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://127.0.0.1:3000" },
        body: JSON.stringify({
          newPassword: "RotatedPassword!2",
          token,
        }),
      }),
    );
    expect(resetRes.status).toBe(200);

    // Replaying the same token MUST fail (single-use).
    const replayRes = await auth.handler(
      new Request("http://127.0.0.1:3000/api/auth/reset-password", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://127.0.0.1:3000" },
        body: JSON.stringify({
          newPassword: "AnotherPassword!3",
          token,
        }),
      }),
    );
    expect(replayRes.status).toBeGreaterThanOrEqual(400);

    // Old session MUST be revoked.
    const oldSession = await auth.api.getSession({ headers: new Headers({ cookie: oldCookie }) });
    expect(oldSession).toBeNull();

    // Old password rejected, new password accepted.
    await expect(
      auth.api.signInEmail({
        body: { email: "recovery@meetshield.test", password: "InitialPassword!1" },
      }),
    ).rejects.toThrow();
    const signInNew = await auth.api.signInEmail({
      body: { email: "recovery@meetshield.test", password: "RotatedPassword!2" },
    });
    expect(signInNew.user.email).toBe("recovery@meetshield.test");
  });

  it("verifies PostgreSQL bytea private storage with SHA-256 tamper detection, size ceiling & retryable purge", async () => {
    const adapter = new PostgresByteaStorageAdapter(pool);
    const auth = createMeetShieldAuth(pool);
    const userRes = await auth.api.signUpEmail({
      body: {
        name: "Bytea Owner",
        email: "byteaowner@meetshield.test",
        password: "StrongPassword!1",
      },
    });
    const ownerCtx: AuthenticatedContext = {
      userId: userRes.user.id,
      email: userRes.user.email,
      role: "LEAD_INVESTIGATOR",
      displayName: "Bytea Owner",
      image: null,
      sessionId: "s-bytea",
    };

    const caseRec = await createOwnedCase(
      ownerCtx,
      { title: "PostgreSQL Bytea Storage Case", sourceContext: "bytea-verify" },
      pool,
    );
    await updateCaseRetentionPolicy(ownerCtx, { caseId: caseRec.id, policy: "30_DAYS" }, pool);

    const bytes = new Uint8Array(Buffer.from("protocol-verified-private-evidence"));
    const state = await retainExplicitMediaArtifact(
      ownerCtx,
      { caseId: caseRec.id, originalName: "evidence.webm", mimeType: "video/webm", bytes },
      { pool, storage: adapter },
    );
    const key = state.retainedMediaPath!;

    const readBack = await readOwnedPrivateArtifact(ownerCtx, caseRec.id, key, {
      pool,
      storage: adapter,
    });
    expect(readBack.bytes).toEqual(bytes);
    expect(readBack.sha256).toBe(state.retainedMediaSha256);

    // Oversized blob rejected before write.
    await expect(
      adapter.putObject({
        userId: ownerCtx.userId,
        caseId: caseRec.id,
        originalName: "too-big.bin",
        bytes: new Uint8Array(MAX_PG_ARTIFACT_BYTES + 1),
      }),
    ).rejects.toThrow(/exceeds PostgreSQL private storage limit/i);

    const checkJob = await enqueueBackgroundJob(
      { jobType: "storage.consistency_check", idempotencyKey: `bytea-check-${randomUUID()}` },
      pool,
    );
    await processNextBackgroundJob({ pool, storage: adapter });
    const checkRow = await pool.query<{ result: { missingOnDisk: string[]; checked: number } }>(
      `SELECT result FROM public.background_jobs WHERE id = $1`,
      [checkJob.id],
    );
    expect(checkRow.rows[0]?.result.missingOnDisk).toHaveLength(0);
    expect(checkRow.rows[0]?.result.checked).toBe(1);

    // Tamper stored SHA-256 metadata -> download must reject mismatch.
    await pool.query(`UPDATE public.media_assets SET sha256 = $2 WHERE storage_key = $1`, [
      key,
      "0".repeat(64),
    ]);
    await expect(
      readOwnedPrivateArtifact(ownerCtx, caseRec.id, key, { pool, storage: adapter }),
    ).rejects.toThrow(/SHA-256 mismatch/i);

    // Restore digest and test retryable purge outage.
    await pool.query(`UPDATE public.media_assets SET sha256 = $2 WHERE storage_key = $1`, [
      key,
      state.retainedMediaSha256,
    ]);
    await pool.query(
      `UPDATE public.retention_policies SET expires_at = now() - interval '1 hour' WHERE case_id = $1`,
      [caseRec.id],
    );
    const purgeJob = await enqueueBackgroundJob(
      {
        jobType: "retention.purge_artifact",
        idempotencyKey: `bytea-purge-${randomUUID()}`,
        payload: { caseId: caseRec.id },
      },
      pool,
    );
    const firstAttempt = await processNextBackgroundJob({
      pool,
      storage: adapter,
      allowRetentionDeletion: true,
      simulateStorageDeleteError: () => {
        throw new Error("Simulated transient purge failure");
      },
    });
    expect(["FAILED", "DEAD_LETTER"]).toContain(firstAttempt.finalStatus);
    const mid = await pool.query<{ retention_state: string }>(
      `SELECT retention_state FROM public.media_assets WHERE storage_key = $1`,
      [key],
    );
    expect(mid.rows[0]?.retention_state).toBe("PENDING_PURGE");

    await pool.query(
      `UPDATE public.background_jobs SET run_after = now() - interval '1 second' WHERE id = $1`,
      [purgeJob.id],
    );
    const retry = await processNextBackgroundJob({
      pool,
      storage: adapter,
      allowRetentionDeletion: true,
    });
    expect(retry.finalStatus).toBe("SUCCEEDED");
    expect((await adapter.headObject(key)).exists).toBe(false);
  });

  it("binds challenge prompts to case/session, enforces expiry, and blocks nonce replay", () => {
    const now = new Date("2026-12-22T12:00:00.000Z");
    const prompt = createChallengePrompt(now, 120, "en", {
      caseId: "case-uuid-123",
      sessionId: "user-session-456",
    });
    expect(prompt.caseId).toBe("case-uuid-123");
    expect(prompt.sessionId).toBe("user-session-456");
    expect(isChallengePromptActive(prompt, new Date("2026-12-22T12:01:00.000Z"))).toBe(true);
    expect(isChallengePromptActive(prompt, new Date("2026-12-22T12:03:00.000Z"))).toBe(false);

    const guard = new ChallengeReplayGuard();
    guard.consume(prompt.nonce);
    expect(guard.hasUsed(prompt.nonce)).toBe(true);
    expect(() => guard.consume(prompt.nonce)).toThrow(ChallengeReplayError);

    const meta = buildChallengeCaptureMetadata(
      { ...prompt, completed: true },
      new Blob(["abc"], { type: "video/webm" }),
      "a".repeat(64),
      2.5,
      new Date("2026-12-22T12:00:10.000Z"),
    );
    expect(meta.caseId).toBe("case-uuid-123");
    expect(meta.sessionId).toBe("user-session-456");
    expect(meta.replayProtected).toBe(true);
    expect(meta.actionVerificationStatus).toBe("NOT_PERFORMED");
    expect(meta.storage).toBe("SESSION_MEMORY_ONLY");
  });
});
