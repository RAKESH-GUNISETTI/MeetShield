import { randomUUID } from "node:crypto";
import { betterAuth } from "better-auth";
import { tanstackStartCookies } from "better-auth/tanstack-start";
import { PostgresDialect, type PostgresDialectConfig, Kysely } from "kysely";

import { getDatabasePool, withSystemTransaction, type DbPoolLike } from "../db/pool";
import { parseUserRole, type UserRole } from "../../src/lib/rbac";
import { requireClaimPermission } from "../../src/lib/authorization";
import type { Permission } from "../../src/lib/rbac";
import { getEmailTransport } from "./email-transport";

export interface AuthenticatedContext {
  userId: string;
  email: string;
  role: UserRole;
  displayName: string;
  image: string | null;
  sessionId: string;
}

const DEFAULT_AUTH_SECRET_MIN_LEN = 32;

function resolveAuthSecret(): string {
  const configured = process.env["BETTER_AUTH_SECRET"]?.trim();
  if (configured && configured.length >= DEFAULT_AUTH_SECRET_MIN_LEN) {
    return configured;
  }
  if (process.env["NODE_ENV"] === "production") {
    throw new Error(
      "BETTER_AUTH_SECRET must be set to at least 32 characters in production PostgreSQL mode.",
    );
  }
  return "meetshield-local-dev-auth-secret-change-before-production-0001";
}

function resolveBaseUrl(): string {
  const configured =
    process.env["BETTER_AUTH_URL"]?.trim() || process.env["APP_ORIGIN"]?.trim() || "";
  if (process.env["VERCEL_ENV"] === "production") {
    if (!configured) {
      throw new Error(
        "BETTER_AUTH_URL must be explicitly set to your public HTTPS origin in Vercel Production.",
      );
    }
    let parsed: URL;
    try {
      parsed = new URL(configured);
    } catch {
      throw new Error("BETTER_AUTH_URL must be a valid HTTPS URL in Vercel Production.");
    }
    const host = parsed.hostname.toLowerCase();
    if (
      parsed.protocol !== "https:" ||
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1"
    ) {
      throw new Error(
        "BETTER_AUTH_URL must use a non-localhost HTTPS origin in Vercel Production.",
      );
    }
    return configured.replace(/\/+$/, "");
  }
  return (configured || "http://127.0.0.1:3000").replace(/\/+$/, "");
}

function resolveTrustedOrigins(): string[] {
  const raw = process.env["MEETSHIELD_TRUSTED_ORIGINS"] ?? "";
  const items = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (items.length > 0) return items;

  const base = resolveBaseUrl();
  try {
    const parsed = new URL(base);
    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
    ) {
      const portSuffix = parsed.port ? `:${parsed.port}` : "";
      return [
        `http://127.0.0.1${portSuffix}`,
        `http://localhost${portSuffix}`,
        "http://127.0.0.1:4179",
        "http://localhost:4179",
      ];
    }
  } catch {
    // Fall back to base URL below.
  }
  return [base];
}

function resolveGoogleOAuthCredentials(): { clientId: string; clientSecret: string } | null {
  const clientId = process.env["GOOGLE_CLIENT_ID"]?.trim() ?? "";
  const clientSecret = process.env["GOOGLE_CLIENT_SECRET"]?.trim() ?? "";
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

export function isGoogleOAuthConfigured(): boolean {
  return resolveGoogleOAuthCredentials() !== null;
}

export function createMeetShieldAuth(pool: DbPoolLike = getDatabasePool()) {
  const kyselyDb = new Kysely({
    dialect: new PostgresDialect({
      pool: pool as unknown as PostgresDialectConfig["pool"],
    }),
  });

  const baseURL = resolveBaseUrl();
  const isHttps = baseURL.startsWith("https://");
  const emailTransport = getEmailTransport();
  const googleCredentials = resolveGoogleOAuthCredentials();

  return betterAuth({
    database: {
      db: kyselyDb,
      type: "postgres",
    },
    baseURL,
    basePath: "/api/auth",
    secret: resolveAuthSecret(),
    trustedOrigins: resolveTrustedOrigins(),
    ...(googleCredentials
      ? {
          socialProviders: {
            google: {
              clientId: googleCredentials.clientId,
              clientSecret: googleCredentials.clientSecret,
              prompt: "select_account",
            },
          },
          account: {
            accountLinking: {
              enabled: true,
              trustedProviders: ["google"],
              allowDifferentEmails: false,
            },
          },
        }
      : {}),
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
      maxPasswordLength: 128,
      autoSignIn: true,
      resetPasswordTokenExpiresIn: 60 * 30,
      revokeSessionsOnPasswordReset: true,
      ...(emailTransport.isConfigured
        ? {
            sendResetPassword: async ({ user, url }) => {
              try {
                await emailTransport.send({
                  to: user.email,
                  subject: "MeetShield — Password reset request",
                  category: "password_reset",
                  text: [
                    `Hello ${user.name || "Investigator"},`,
                    "",
                    "A password reset was requested for your MeetShield account.",
                    "This link expires in 30 minutes and can only be used once:",
                    url,
                    "",
                    "If you did not request this reset, you can safely ignore this message.",
                  ].join("\n"),
                });
              } catch (err) {
                console.error(
                  "[MeetShield SMTP password-reset delivery failed]",
                  err instanceof Error ? err.message : "Unknown delivery error",
                );
                throw err;
              }
            },
          }
        : {}),
    },
    ...(emailTransport.isConfigured
      ? {
          emailVerification: {
            sendVerificationEmail: async ({ user, url }) => {
              await emailTransport.send({
                to: user.email,
                subject: "MeetShield — Verify your email address",
                category: "email_verification",
                text: [
                  `Hello ${user.name || "Investigator"},`,
                  "",
                  "Please verify your MeetShield account email address:",
                  url,
                ].join("\n"),
              });
            },
          },
        }
      : {}),
    session: {
      expiresIn: 60 * 60 * 24 * 7,
      updateAge: 60 * 60 * 24,
      cookieCache: {
        enabled: false,
      },
    },
    rateLimit: {
      enabled: process.env["NODE_ENV"] !== "test",
      window: 60,
      max: 30,
    },
    user: {
      additionalFields: {
        role: {
          type: "string",
          required: false,
          defaultValue: "ANALYST",
          input: false,
        },
      },
    },
    advanced: {
      disableOriginCheck: false,
      disableCSRFCheck: false,
      useSecureCookies: isHttps,
      ipAddress: {
        ipAddressHeaders: ["x-forwarded-for", "x-real-ip", "cf-connecting-ip"],
      },
      database: {
        generateId: () => randomUUID(),
      },
      defaultCookieAttributes: {
        httpOnly: true,
        sameSite: "lax",
        secure: isHttps,
        path: "/",
      },
    },
    plugins: [tanstackStartCookies()],
  });
}

let cachedDefaultAuth: ReturnType<typeof createMeetShieldAuth> | null = null;
let cachedTestAuth: ReturnType<typeof createMeetShieldAuth> | null = null;

export function getMeetShieldAuth(pool?: DbPoolLike): ReturnType<typeof createMeetShieldAuth> {
  if (pool) {
    cachedTestAuth = createMeetShieldAuth(pool);
    return cachedTestAuth;
  }
  if (!cachedDefaultAuth) {
    cachedDefaultAuth = createMeetShieldAuth();
  }
  return cachedDefaultAuth;
}

export function resetCachedAuth(): void {
  cachedDefaultAuth = null;
  cachedTestAuth = null;
}

export async function requireAuthenticatedContext(
  headers: Headers,
  pool?: DbPoolLike,
): Promise<AuthenticatedContext> {
  const targetPool = pool ?? getDatabasePool();
  const auth = pool ? createMeetShieldAuth(pool) : getMeetShieldAuth();
  const session = await auth.api.getSession({ headers });
  if (!session?.user || !session?.session) {
    throw new Error("Unauthorized: Valid authenticated session required.");
  }

  // Better Auth has cookieCache disabled, so getSession() already loads public."user"
  // (including additionalFields.role) authoritatively from PostgreSQL on every request.
  // Only issue a fallback SELECT if role is missing from the session payload.
  const sessionUser = session.user as {
    id: string;
    email: string;
    name: string;
    image?: string | null;
    role?: string | null;
  };
  let userRow: {
    id: string;
    email: string;
    name: string;
    image: string | null;
    role: string | null;
  } | null =
    typeof sessionUser.role === "string" && sessionUser.role.length > 0
      ? {
          id: sessionUser.id,
          email: sessionUser.email,
          name: sessionUser.name,
          image: sessionUser.image ?? null,
          role: sessionUser.role,
        }
      : null;

  if (!userRow) {
    const userResult = await targetPool.query<{
      id: string;
      email: string;
      name: string;
      image: string | null;
      role: string | null;
    }>(`SELECT "id", "email", "name", "image", "role" FROM public."user" WHERE "id" = $1`, [
      session.user.id,
    ]);
    userRow = userResult.rows[0] ?? null;
  }
  if (!userRow) {
    throw new Error("Unauthorized: User account not found.");
  }

  const parsedRole = parseUserRole(userRow.role) ?? "ANALYST";

  return {
    userId: userRow.id,
    email: userRow.email,
    role: parsedRole,
    displayName: userRow.name,
    image: userRow.image,
    sessionId: session.session.id,
  };
}

export function assertServerPermission(
  ctx: AuthenticatedContext,
  permission: Permission,
): UserRole {
  return requireClaimPermission({ app_metadata: { role: ctx.role } }, permission);
}

export interface AdminUserSummary {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  createdAt: string;
}

export async function listUsersAdmin(
  pool: DbPoolLike = getDatabasePool(),
): Promise<AdminUserSummary[]> {
  const res = await pool.query<{
    id: string;
    name: string;
    email: string;
    role: string | null;
    createdAt: Date | string;
  }>(
    `SELECT "id", "name", "email", "role", "createdAt"
     FROM public."user"
     ORDER BY "createdAt" ASC
     LIMIT 200`,
  );
  return res.rows.map((r) => ({
    id: r.id,
    name: r.name,
    email: r.email,
    role: parseUserRole(r.role) ?? "ANALYST",
    createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
  }));
}

/**
 * Administrative-only server helper for role provisioning (sets app.allow_role_admin_write).
 * Never exposed to unauthenticated or self-service profile endpoints.
 */
export async function assignUserRoleAdmin(
  userId: string,
  nextRole: UserRole,
  pool: DbPoolLike = getDatabasePool(),
  actor?: { actorId: string; actorName: string },
): Promise<void> {
  const validated = parseUserRole(nextRole);
  if (!validated) {
    throw new Error(`Invalid MeetShield role: ${String(nextRole)}`);
  }
  await withSystemTransaction(async (client) => {
    await client.query(`SELECT pg_catalog.set_config('app.allow_role_admin_write', 'true', true)`);
    const res = await client.query(`UPDATE public."user" SET "role" = $2 WHERE "id" = $1`, [
      userId,
      validated,
    ]);
    if ((res.rowCount ?? 0) === 0) {
      throw new Error(`User ${userId} does not exist.`);
    }
    await client.query(
      `INSERT INTO public.audit_events (owner_id, actor_id, actor_name, actor_role, event_type, summary, details)
       VALUES ($1, $2, $3, 'ADMIN', 'user.role_assigned', $4, $5::jsonb)`,
      [
        userId,
        actor?.actorId ?? "system-admin",
        actor?.actorName ?? "MeetShield Administrator",
        `Assigned role ${validated}`,
        JSON.stringify({ targetUserId: userId, role: validated }),
      ],
    );
  }, pool);
}
