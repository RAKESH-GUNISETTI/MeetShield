import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Page } from "@playwright/test";
import { Pool } from "pg";
import type { SupportedLanguage } from "../../src/lib/preferences";

export const FIXTURE_EMAIL = "e2e-fixture@meetshield.test";
export const FIXTURE_PASSWORD = "MeetShieldE2E_Password_2026!";
export const FIXTURE_CASE_ID = "00000000-0000-4000-8000-000000000101";
export const appOrigin = "http://127.0.0.1:4179";

function loadDatabaseAdminUrl(): string {
  if (process.env["MEETSHIELD_REAL_PG_ADMIN_URL"])
    return process.env["MEETSHIELD_REAL_PG_ADMIN_URL"];
  if (process.env["DATABASE_ADMIN_URL"]) return process.env["DATABASE_ADMIN_URL"];
  const envPath = path.resolve(process.cwd(), ".env.local");
  if (existsSync(envPath)) {
    for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.startsWith("DATABASE_ADMIN_URL=")) {
        return trimmed
          .slice("DATABASE_ADMIN_URL=".length)
          .trim()
          .replace(/^["']|["']$/g, "");
      }
      if (trimmed.startsWith("DATABASE_URL=")) {
        const val = trimmed
          .slice("DATABASE_URL=".length)
          .trim()
          .replace(/^["']|["']$/g, "");
        if (val) return val;
      }
    }
  }
  throw new Error(
    "Set DATABASE_ADMIN_URL or MEETSHIELD_REAL_PG_ADMIN_URL (or configure .env.local) for PostgreSQL Playwright E2E tests.",
  );
}

export const fixtureCaseTemplates = Array.from({ length: 25 }, (_, index) => {
  const suffix = String(index + 1).padStart(2, "0");
  return {
    id: `00000000-0000-4000-8000-${String(index + 101).padStart(12, "0")}`,
    title: `Synthetic investigation ${suffix}`,
    source_context: "Deterministic PostgreSQL E2E case fixture.",
    status: index % 4 === 0 ? "CLOSED" : index % 4 === 1 ? "PENDING_REVIEW" : "OPEN",
    created_at: `2026-01-${String(Math.min(index + 1, 28)).padStart(2, "0")}T00:00:00.000Z`,
    updated_at: new Date(Date.UTC(2026, 0, 25 - index)).toISOString(),
  };
});

async function parseCookieHeader(
  setCookies: string[],
): Promise<
  Array<{ name: string; value: string; url: string; httpOnly: boolean; sameSite: "Lax" }>
> {
  return setCookies
    .map((raw) => raw.split(";")[0]?.trim() ?? "")
    .filter((pair) => pair.includes("="))
    .map((pair) => {
      const idx = pair.indexOf("=");
      return {
        name: pair.slice(0, idx),
        value: pair.slice(idx + 1),
        url: appOrigin,
        httpOnly: true,
        sameSite: "Lax" as const,
      };
    });
}

let cachedSession: {
  userId: string;
  cookies: Array<{ name: string; value: string; url: string; httpOnly: boolean; sameSite: "Lax" }>;
} | null = null;
let seededCases = false;

/**
 * Authenticates a real Better Auth user against the running PostgreSQL-backed app
 * on 127.0.0.1:4179, seeds 25 deterministic cases in PostgreSQL, and attaches the
 * real HttpOnly session cookie to the Playwright browser context.
 * Reuses the session cookie and case rows across tests in the worker process to stay
 * safely below Better Auth's live auth rate limits.
 */
export async function installPostgresFixture(page: Page, language: SupportedLanguage = "en") {
  if (!cachedSession) {
    const signInRes = await fetch(`${appOrigin}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: appOrigin },
      body: JSON.stringify({ email: FIXTURE_EMAIL, password: FIXTURE_PASSWORD }),
    });

    let setCookies: string[] = [];
    let userId = "";

    if (signInRes.ok) {
      setCookies = signInRes.headers.getSetCookie?.() ?? [];
      const data = (await signInRes.json()) as { user: { id: string } };
      userId = data.user.id;
    } else if (signInRes.status === 401 || signInRes.status === 404) {
      const signUpRes = await fetch(`${appOrigin}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: appOrigin },
        body: JSON.stringify({
          name: "Browser Fixture",
          email: FIXTURE_EMAIL,
          password: FIXTURE_PASSWORD,
        }),
      });
      if (!signUpRes.ok) {
        const errText = await signUpRes.text().catch(() => "");
        throw new Error(
          `Failed to bootstrap PostgreSQL E2E user (${signUpRes.status}): ${errText}`,
        );
      }
      setCookies = signUpRes.headers.getSetCookie?.() ?? [];
      const data = (await signUpRes.json()) as { user: { id: string } };
      userId = data.user.id;
    } else {
      const errText = await signInRes.text().catch(() => "");
      throw new Error(
        `Unexpected PostgreSQL E2E sign-in response (${signInRes.status}): ${errText}`,
      );
    }

    const cookies = await parseCookieHeader(setCookies);
    if (cookies.length === 0) {
      throw new Error("Better Auth did not issue a session cookie for the E2E fixture user.");
    }
    cachedSession = { userId, cookies };
  }

  const { userId, cookies } = cachedSession;
  const pool = new Pool({ connectionString: loadDatabaseAdminUrl(), max: 2 });
  const client = await pool.connect();
  try {
    // Scope inserts transaction-locally to the fixture user so seeding works
    // even when DATABASE_URL uses the RLS-enforced application role.
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.current_user_id', $1, true)", [userId]);
    await client.query("SELECT set_config('app.current_user_role', 'ANALYST', true)");
    await client.query(
      `INSERT INTO public.profiles (id, display_name, preferences)
       VALUES ($1, 'Browser Fixture', jsonb_build_object('theme', 'dark', 'language', $2::text, 'timezone', 'UTC', 'notifications', jsonb_build_object('caseStatusChanges', true, 'highRiskAlerts', true, 'retentionExpiryWarnings', true, 'reviewEscalations', true)))
       ON CONFLICT (id) DO UPDATE
       SET display_name = 'Browser Fixture',
           preferences = jsonb_set(public.profiles.preferences, '{language}', to_jsonb($2::text))`,
      [userId, language],
    );

    if (!seededCases) {
      for (const row of fixtureCaseTemplates) {
        await client.query(
          `INSERT INTO public.cases (id, owner_id, title, source_context, status, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::timestamptz)
           ON CONFLICT (id) DO NOTHING`,
          [
            row.id,
            userId,
            row.title,
            row.source_context,
            row.status,
            row.created_at,
            row.updated_at,
          ],
        );
      }
      seededCases = true;
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
    await pool.end();
  }

  await page.context().addCookies(cookies);

  return {
    userId,
    cases: fixtureCaseTemplates.map((c) => ({ ...c, owner_id: userId })),
    mockedRequests: [] as Array<{ method: string; path: string }>,
    unexpectedRequests: [] as string[],
  };
}
