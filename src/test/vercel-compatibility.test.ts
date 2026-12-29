// @vitest-environment node
import { readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  buildPgPoolConfig,
  getPoolDiagnostics,
  isLocalhostDatabaseUrl,
  isPooledDatabaseUrl,
  isServerlessRuntime,
  resolvePgSslMode,
  type DbClientLike,
  type DbPoolLike,
} from "../../server/db/pool";
import { applyMigrations } from "../../server/db/migrator";
import {
  enqueueBackgroundJob,
  processNextBackgroundJob,
  runBoundedJobSweep,
} from "../../server/jobs/job-queue";
import { resetCachedAuth, getMeetShieldAuth } from "../../server/auth/auth";
import {
  getEmailTransport,
  getMemoryEmailOutbox,
  resetMemoryEmailOutbox,
} from "../../server/auth/email-transport";

const ORIG_ENV = {
  VERCEL: process.env["VERCEL"],
  VERCEL_ENV: process.env["VERCEL_ENV"],
  NODE_ENV: process.env["NODE_ENV"],
  DATABASE_URL: process.env["DATABASE_URL"],
  BETTER_AUTH_URL: process.env["BETTER_AUTH_URL"],
  BETTER_AUTH_SECRET: process.env["BETTER_AUTH_SECRET"],
  PG_POOL_MAX: process.env["PG_POOL_MAX"],
  PG_IDLE_TIMEOUT_MS: process.env["PG_IDLE_TIMEOUT_MS"],
  PG_STATEMENT_TIMEOUT_MS: process.env["PG_STATEMENT_TIMEOUT_MS"],
  PGSSLMODE: process.env["PGSSLMODE"],
  PGSSLROOTCERT: process.env["PGSSLROOTCERT"],
  MEETSHIELD_EMAIL_TRANSPORT: process.env["MEETSHIELD_EMAIL_TRANSPORT"],
  MEETSHIELD_EMAIL_FROM: process.env["MEETSHIELD_EMAIL_FROM"],
  MEETSHIELD_EMAIL_FROM_NAME: process.env["MEETSHIELD_EMAIL_FROM_NAME"],
  MEETSHIELD_CRON_SECRET: process.env["MEETSHIELD_CRON_SECRET"],
  CRON_SECRET: process.env["CRON_SECRET"],
};

function restoreEnv() {
  for (const [k, v] of Object.entries(ORIG_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

function createPglitePool(pg: PGlite): DbPoolLike {
  let queue: Promise<void> = Promise.resolve();
  const run = async (
    sqlText: string | { text: string; values?: unknown[] },
    params?: readonly unknown[],
  ) => {
    const text = typeof sqlText === "string" ? sqlText : sqlText.text;
    const values = typeof sqlText === "string" ? params : (sqlText.values ?? params);
    if (!values || values.length === 0) {
      const results = await pg.exec(text);
      const last = results[results.length - 1];
      return { rows: (last?.rows ?? []) as never[], rowCount: last?.affectedRows ?? 0 };
    }
    const res = await pg.query(text, [...values]);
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
      const client: DbClientLike & { release(): void } = {
        query: run as DbClientLike["query"],
        release: () => release(),
      };
      return client;
    },
    async end() {
      await pg.close();
    },
  };
}

let pg: PGlite;
let pool: DbPoolLike;

beforeAll(async () => {
  pg = new PGlite();
  pool = createPglitePool(pg);
  await applyMigrations(pool);
}, 45_000);

afterAll(async () => {
  await pool.end();
});

afterEach(() => {
  restoreEnv();
  resetCachedAuth();
  resetMemoryEmailOutbox();
});

describe("Vercel serverless compatibility & PostgreSQL defaults", () => {
  it("switches pool defaults to serverless-safe bounds when VERCEL=1", () => {
    delete process.env["VERCEL"];
    delete process.env["PG_POOL_MAX"];
    delete process.env["PG_IDLE_TIMEOUT_MS"];
    expect(isServerlessRuntime()).toBe(false);
    expect(getPoolDiagnostics()).toMatchObject({
      serverlessMode: false,
      maxConnections: 12,
      idleTimeoutMs: 30_000,
    });

    process.env["VERCEL"] = "1";
    process.env["PGSSLMODE"] = "verify-full";
    expect(isServerlessRuntime()).toBe(true);
    expect(getPoolDiagnostics()).toMatchObject({
      serverlessMode: true,
      maxConnections: 2,
      idleTimeoutMs: 5_000,
      sslMode: "verify-full",
    });
  });

  it("executes a bounded, idempotent serverless job sweep without leaving a daemon running", async () => {
    const first = await runBoundedJobSweep({
      pool,
      maxJobs: 5,
      maxDurationMs: 5_000,
    });
    expect(first.enqueuedScan).toBe(true);
    expect(first.enqueuedAudit).toBe(true);
    expect(first.processedCount).toBeGreaterThanOrEqual(1);
    expect(first.elapsedMs).toBeLessThan(5_000);

    // Repeating inside the same minute/5-min bucket must deduplicate idempotently.
    const second = await runBoundedJobSweep({
      pool,
      maxJobs: 5,
      maxDurationMs: 5_000,
    });
    expect(second.enqueuedScan).toBe(false);
    expect(second.enqueuedAudit).toBe(false);
  });

  it("enforces fail-closed auth on /api/cron/jobs and exposes PostgreSQL health route", async () => {
    const { Route: HealthRoute } = await import("../routes/api.health");
    expect(HealthRoute).toBeDefined();

    const { Route: CronRoute } = await import("../routes/api.cron.jobs");
    const handlers = CronRoute.options.server?.handlers as
      { POST?: (ctx: { request: Request }) => Promise<Response> } | undefined;
    const handler = handlers?.POST;
    expect(handler).toBeDefined();

    delete process.env["MEETSHIELD_CRON_SECRET"];
    const unconfigured = await handler!({
      request: new Request("http://127.0.0.1:3000/api/cron/jobs", { method: "POST" }),
    });
    expect(unconfigured.status).toBe(503);

    process.env["MEETSHIELD_CRON_SECRET"] = "cron-secret-test-value-123456";
    const badToken = await handler!({
      request: new Request("http://127.0.0.1:3000/api/cron/jobs", {
        method: "POST",
        headers: { authorization: "Bearer wrong-token" },
      }),
    });
    expect(badToken.status).toBe(401);
  });

  it("keeps email transport explicitly unconfigured by default and supports display-name config", async () => {
    delete process.env["MEETSHIELD_EMAIL_TRANSPORT"];
    const disabled = getEmailTransport();
    expect(disabled.isConfigured).toBe(false);
    await expect(
      disabled.send({
        to: "analyst@example.test",
        subject: "Reset",
        text: "Test",
        category: "password_reset",
      }),
    ).rejects.toThrow(/not configured/i);

    process.env["MEETSHIELD_EMAIL_TRANSPORT"] = "memory";
    process.env["MEETSHIELD_EMAIL_FROM"] = "security@meetshield.example.test";
    process.env["MEETSHIELD_EMAIL_FROM_NAME"] = "MeetShield Security";
    const mem = getEmailTransport();
    expect(mem.isConfigured).toBe(true);
    await mem.send({
      to: "analyst@example.test",
      subject: "Reset Password",
      text: "Reset link",
      category: "password_reset",
    });
    expect(getMemoryEmailOutbox()).toHaveLength(1);
    expect(getMemoryEmailOutbox()[0]?.from).toBe("security@meetshield.example.test");
  });

  it("handles Neon pooled URLs, strict production TLS defaults, and PGSSLROOTCERT safely", () => {
    const neonPooled =
      "postgresql://meetshield_app:pw@ep-demo-pooler.us-east-1.aws.neon.tech/neondb?sslmode=verify-full";
    const neonDirect =
      "postgresql://neondb_owner:pw@ep-demo.us-east-1.aws.neon.tech/neondb?sslmode=require";
    const localUrl = "postgresql://meetshield_app:pw@127.0.0.1:5432/meetshield";

    expect(isLocalhostDatabaseUrl(localUrl)).toBe(true);
    expect(isLocalhostDatabaseUrl(neonPooled)).toBe(false);
    expect(isPooledDatabaseUrl(neonPooled)).toBe(true);
    expect(isPooledDatabaseUrl(neonDirect)).toBe(false);

    // Remote production URL defaults to verify-full when PGSSLMODE and ?sslmode are absent.
    delete process.env["PGSSLMODE"];
    delete process.env["PGSSLROOTCERT"];
    process.env["NODE_ENV"] = "production";
    expect(resolvePgSslMode("postgresql://app:pw@db.example.com:5432/meetshield")).toBe(
      "verify-full",
    );
    expect(resolvePgSslMode(localUrl)).toBe("disable");

    // Pooled Neon endpoint uses client-side query_timeout instead of startup statement_timeout
    // and strips duplicate sslmode query param after building explicit ssl config.
    process.env["PGSSLROOTCERT"] = "-----BEGIN CERTIFICATE-----\\nTEST\\n-----END CERTIFICATE-----";
    const pooledCfg = buildPgPoolConfig(neonPooled);
    expect(pooledCfg.query_timeout).toBe(15_000);
    expect(pooledCfg.statement_timeout).toBeUndefined();
    expect(pooledCfg.connectionString).not.toContain("sslmode=");
    expect(pooledCfg.ssl).toMatchObject({
      rejectUnauthorized: true,
      ca: "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----",
    });

    const directCfg = buildPgPoolConfig(neonDirect);
    expect(directCfg.statement_timeout).toBe(15_000);
    expect(directCfg.query_timeout).toBeUndefined();
    expect(directCfg.ssl).toMatchObject({ rejectUnauthorized: false });
  });

  it("skips local-disk backup.orchestrate jobs inside serverless runtimes", async () => {
    process.env["VERCEL"] = "1";
    const enq = await enqueueBackgroundJob(
      {
        jobType: "backup.orchestrate",
        idempotencyKey: "serverless-backup-skip-test",
      },
      pool,
    );
    const step = await processNextBackgroundJob({ pool });
    expect(step.processed).toBe(true);
    expect(step.jobId).toBe(enq.id);
    expect(step.finalStatus).toBe("SKIPPED");
  });

  it("accepts Vercel native CRON_SECRET fallback on /api/cron/jobs and enforces HTTPS BETTER_AUTH_URL in Vercel prod", async () => {
    const { Route: CronRoute } = await import("../routes/api.cron.jobs");
    const handlers = CronRoute.options.server?.handlers as
      { POST?: (ctx: { request: Request }) => Promise<Response> } | undefined;
    delete process.env["MEETSHIELD_CRON_SECRET"];
    process.env["CRON_SECRET"] = "vercel-native-cron-secret-test-value";

    const wrong = await handlers!.POST!({
      request: new Request("http://127.0.0.1:3000/api/cron/jobs", {
        method: "POST",
        headers: { authorization: "Bearer nope" },
      }),
    });
    expect(wrong.status).toBe(401);

    process.env["VERCEL_ENV"] = "production";
    process.env["BETTER_AUTH_SECRET"] = "a-very-long-test-secret-with-at-least-32-chars";
    delete process.env["BETTER_AUTH_URL"];
    expect(() => getMeetShieldAuth(pool)).toThrow(/BETTER_AUTH_URL/i);

    process.env["BETTER_AUTH_URL"] = "http://localhost:8080";
    expect(() => getMeetShieldAuth(pool)).toThrow(/non-localhost HTTPS/i);

    process.env["BETTER_AUTH_URL"] = "https://meetshield.example.vercel.app";
    expect(() => getMeetShieldAuth(pool)).not.toThrow();
  });

  it("ships a valid Hobby-compatible vercel.json targeting /api/cron/jobs and static WASM/model headers", () => {
    const raw = readFileSync(path.resolve(process.cwd(), "vercel.json"), "utf8");
    const parsed = JSON.parse(raw) as {
      buildCommand?: string;
      installCommand?: string;
      crons?: Array<{ path: string; schedule: string }>;
      headers?: Array<{ source: string }>;
    };
    expect(parsed.buildCommand).toBe("NITRO_PRESET=vercel npm run build:postgres");
    expect(parsed.installCommand).toBe("npm ci");
    expect(parsed.crons).toEqual([{ path: "/api/cron/jobs", schedule: "0 3 * * *" }]);
    expect(parsed.headers?.length).toBeGreaterThanOrEqual(4);
  });
});
