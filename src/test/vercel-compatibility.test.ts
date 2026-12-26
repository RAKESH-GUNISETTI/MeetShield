// @vitest-environment node
import { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  getPoolDiagnostics,
  isServerlessRuntime,
  type DbClientLike,
  type DbPoolLike,
} from "../../server/db/pool";
import { applyMigrations } from "../../server/db/migrator";
import { runBoundedJobSweep } from "../../server/jobs/job-queue";
import {
  getEmailTransport,
  getMemoryEmailOutbox,
  resetMemoryEmailOutbox,
} from "../../server/auth/email-transport";

const ORIG_ENV = {
  VERCEL: process.env["VERCEL"],
  PG_POOL_MAX: process.env["PG_POOL_MAX"],
  PG_IDLE_TIMEOUT_MS: process.env["PG_IDLE_TIMEOUT_MS"],
  PG_STATEMENT_TIMEOUT_MS: process.env["PG_STATEMENT_TIMEOUT_MS"],
  PGSSLMODE: process.env["PGSSLMODE"],
  MEETSHIELD_EMAIL_TRANSPORT: process.env["MEETSHIELD_EMAIL_TRANSPORT"],
  MEETSHIELD_EMAIL_FROM: process.env["MEETSHIELD_EMAIL_FROM"],
  MEETSHIELD_EMAIL_FROM_NAME: process.env["MEETSHIELD_EMAIL_FROM_NAME"],
  MEETSHIELD_CRON_SECRET: process.env["MEETSHIELD_CRON_SECRET"],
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
      maxConnections: 1,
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
});
