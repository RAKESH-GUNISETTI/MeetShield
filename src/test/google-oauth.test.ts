// @vitest-environment node
import { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import {
  createMeetShieldAuth,
  isGoogleOAuthConfigured,
  resetCachedAuth,
} from "../../server/auth/auth";
import { applyMigrations } from "../../server/db/migrator";
import type { DbClientLike, DbPoolLike } from "../../server/db/pool";

const ORIGINAL_CLIENT_ID = process.env["GOOGLE_CLIENT_ID"];
const ORIGINAL_CLIENT_SECRET = process.env["GOOGLE_CLIENT_SECRET"];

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

function restoreEnv() {
  if (ORIGINAL_CLIENT_ID === undefined) {
    delete process.env["GOOGLE_CLIENT_ID"];
  } else {
    process.env["GOOGLE_CLIENT_ID"] = ORIGINAL_CLIENT_ID;
  }
  if (ORIGINAL_CLIENT_SECRET === undefined) {
    delete process.env["GOOGLE_CLIENT_SECRET"];
  } else {
    process.env["GOOGLE_CLIENT_SECRET"] = ORIGINAL_CLIENT_SECRET;
  }
  resetCachedAuth();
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
  vi.restoreAllMocks();
});

describe("Better Auth Google OAuth configuration", () => {
  it("reports Google OAuth as unconfigured unless both client ID and secret are set", () => {
    delete process.env["GOOGLE_CLIENT_ID"];
    delete process.env["GOOGLE_CLIENT_SECRET"];
    expect(isGoogleOAuthConfigured()).toBe(false);

    process.env["GOOGLE_CLIENT_ID"] = "test-client-id.apps.googleusercontent.com";
    expect(isGoogleOAuthConfigured()).toBe(false);

    process.env["GOOGLE_CLIENT_ID"] = "";
    process.env["GOOGLE_CLIENT_SECRET"] = "test-secret";
    expect(isGoogleOAuthConfigured()).toBe(false);

    process.env["GOOGLE_CLIENT_ID"] = "test-client-id.apps.googleusercontent.com";
    process.env["GOOGLE_CLIENT_SECRET"] = "test-secret";
    expect(isGoogleOAuthConfigured()).toBe(true);
  });

  it("enables Google social provider with safe account linking only when credentials are configured", () => {
    delete process.env["GOOGLE_CLIENT_ID"];
    delete process.env["GOOGLE_CLIENT_SECRET"];
    const authDisabled = createMeetShieldAuth(pool);
    expect(authDisabled.options.socialProviders?.google).toBeUndefined();

    process.env["GOOGLE_CLIENT_ID"] = "123456.apps.googleusercontent.com";
    process.env["GOOGLE_CLIENT_SECRET"] = "secret-value-for-unit-test";
    const authEnabled = createMeetShieldAuth(pool);
    expect(authEnabled.options.socialProviders?.google).toMatchObject({
      clientId: "123456.apps.googleusercontent.com",
      clientSecret: "secret-value-for-unit-test",
      prompt: "select_account",
    });
    expect(authEnabled.options.account?.accountLinking).toMatchObject({
      enabled: true,
      trustedProviders: ["google"],
      allowDifferentEmails: false,
    });
  });

  it("rejects Google OAuth initiation when credentials are not configured", async () => {
    delete process.env["GOOGLE_CLIENT_ID"];
    delete process.env["GOOGLE_CLIENT_SECRET"];
    const auth = createMeetShieldAuth(pool);

    const req = new Request("http://127.0.0.1:3000/api/auth/sign-in/social", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://127.0.0.1:3000",
      },
      body: JSON.stringify({ provider: "google", callbackURL: "/" }),
    });
    const res = await auth.handler(req);
    expect(res.status).toBeGreaterThanOrEqual(400);
  });

  it("initiates Google OAuth with callback URL and rejects mismatched callback state", async () => {
    process.env["GOOGLE_CLIENT_ID"] = "123456.apps.googleusercontent.com";
    process.env["GOOGLE_CLIENT_SECRET"] = "secret-value-for-unit-test";
    const auth = createMeetShieldAuth(pool);

    const initReq = new Request("http://127.0.0.1:3000/api/auth/sign-in/social", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://127.0.0.1:3000",
      },
      body: JSON.stringify({
        provider: "google",
        callbackURL: "/",
        errorCallbackURL: "/auth?oauth_error=google",
      }),
    });
    const initRes = await auth.handler(initReq);
    expect(initRes.status).toBe(200);
    const initBody = (await initRes.json()) as { url?: string; redirect?: boolean };
    expect(initBody.url).toContain("https://accounts.google.com/o/oauth2");
    expect(initBody.url).toContain(
      encodeURIComponent("http://127.0.0.1:3000/api/auth/callback/google"),
    );
    expect(initBody.url).toContain("state=");

    // Callback with forged/invalid state must fail closed (redirect to error or 4xx).
    const badCbReq = new Request(
      "http://127.0.0.1:3000/api/auth/callback/google?code=fake-code&state=invalid-state",
      { method: "GET" },
    );
    const badCbRes = await auth.handler(badCbReq);
    const location = badCbRes.headers.get("location") ?? "";
    expect(badCbRes.status >= 400 || location.includes("error")).toBe(true);
  });
});
