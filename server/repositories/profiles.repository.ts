import type { AuthenticatedContext } from "../auth/auth";
import { getDatabasePool, withAuthenticatedTransaction, type DbPoolLike } from "../db/pool";
import { ProfileSettingsSchema, enforceRateLimit } from "../../src/lib/security";
import { getDefaultPreferences, type UserPreferences } from "../../src/lib/preferences";
import { appendAuditEvent } from "./audit.repository";

export interface ProfileRow {
  id: string;
  display_name: string;
  avatar_path: string | null;
  job_title: string;
  department: string;
  organization: string;
  phone: string;
  bio: string;
  preferences: UserPreferences;
  created_at: string;
  updated_at: string;
}

function serializeProfile(row: {
  id: string;
  display_name: string;
  avatar_path: string | null;
  job_title: string;
  department: string;
  organization: string;
  phone: string;
  bio: string;
  preferences: unknown;
  created_at: Date | string;
  updated_at: Date | string;
}): ProfileRow {
  return {
    id: row.id,
    display_name: row.display_name,
    avatar_path: row.avatar_path,
    job_title: row.job_title ?? "",
    department: row.department ?? "",
    organization: row.organization ?? "",
    phone: row.phone ?? "",
    bio: row.bio ?? "",
    preferences:
      row.preferences && typeof row.preferences === "object"
        ? (row.preferences as UserPreferences)
        : getDefaultPreferences(),
    created_at:
      row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updated_at:
      row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  };
}

export async function ensureAndGetProfile(
  ctx: AuthenticatedContext,
  pool: DbPoolLike = getDatabasePool(),
): Promise<ProfileRow> {
  return withAuthenticatedTransaction(
    { userId: ctx.userId, role: ctx.role },
    async (client) => {
      const fallbackName =
        ctx.displayName?.trim() || ctx.email.split("@")[0] || "MeetShield Investigator";
      await client.query(
        `INSERT INTO public.profiles (id, display_name, avatar_path)
         VALUES ($1, $2, $3)
         ON CONFLICT (id) DO NOTHING`,
        [ctx.userId, fallbackName.slice(0, 80), ctx.image],
      );
      const res = await client.query<{
        id: string;
        display_name: string;
        avatar_path: string | null;
        job_title: string;
        department: string;
        organization: string;
        phone: string;
        bio: string;
        preferences: unknown;
        created_at: Date | string;
        updated_at: Date | string;
      }>(
        `SELECT id, display_name, avatar_path, job_title, department, organization, phone, bio, preferences, created_at, updated_at
         FROM public.profiles
         WHERE id = $1`,
        [ctx.userId],
      );
      return serializeProfile(res.rows[0]!);
    },
    pool,
  );
}

export async function saveProfileSettings(
  ctx: AuthenticatedContext,
  input: unknown,
  pool: DbPoolLike = getDatabasePool(),
): Promise<ProfileRow> {
  enforceRateLimit(`pg:profile:save:${ctx.userId}`, 20, 60_000);
  const parsed = ProfileSettingsSchema.parse(input);
  await ensureAndGetProfile(ctx, pool);

  return withAuthenticatedTransaction(
    { userId: ctx.userId, role: ctx.role },
    async (client) => {
      await client.query(`UPDATE public."user" SET "name" = $2 WHERE "id" = $1`, [
        ctx.userId,
        parsed.displayName,
      ]);
      const res = await client.query<{
        id: string;
        display_name: string;
        avatar_path: string | null;
        job_title: string;
        department: string;
        organization: string;
        phone: string;
        bio: string;
        preferences: unknown;
        created_at: Date | string;
        updated_at: Date | string;
      }>(
        `UPDATE public.profiles
         SET display_name = $2,
             job_title = $3,
             department = $4,
             organization = $5,
             phone = $6,
             bio = $7,
             preferences = $8::jsonb
         WHERE id = $1
         RETURNING id, display_name, avatar_path, job_title, department, organization, phone, bio, preferences, created_at, updated_at`,
        [
          ctx.userId,
          parsed.displayName,
          parsed.jobTitle,
          parsed.department,
          parsed.organization,
          parsed.phone,
          parsed.bio,
          JSON.stringify(parsed.preferences),
        ],
      );
      await appendAuditEvent(client, {
        ownerId: ctx.userId,
        actorId: ctx.userId,
        actorName: parsed.displayName,
        actorRole: ctx.role,
        eventType: "profile.updated",
        summary: "Updated investigator profile and workspace preferences",
      });
      return serializeProfile(res.rows[0]!);
    },
    pool,
  );
}

export async function updateProfileAvatar(
  ctx: AuthenticatedContext,
  avatarPath: string | null,
  pool: DbPoolLike = getDatabasePool(),
): Promise<ProfileRow> {
  enforceRateLimit(`pg:profile:avatar:${ctx.userId}`, 15, 60_000);
  if (avatarPath !== null) {
    if (avatarPath.length > 2_500_000) {
      throw new Error("Cropped avatar payload exceeds allowed size.");
    }
    if (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(avatarPath)) {
      throw new Error("Avatar must be a PNG, JPEG, or WebP cropped data URL.");
    }
  }
  await ensureAndGetProfile(ctx, pool);

  return withAuthenticatedTransaction(
    { userId: ctx.userId, role: ctx.role },
    async (client) => {
      await client.query(`UPDATE public."user" SET "image" = $2 WHERE "id" = $1`, [
        ctx.userId,
        avatarPath,
      ]);
      const res = await client.query<{
        id: string;
        display_name: string;
        avatar_path: string | null;
        job_title: string;
        department: string;
        organization: string;
        phone: string;
        bio: string;
        preferences: unknown;
        created_at: Date | string;
        updated_at: Date | string;
      }>(
        `UPDATE public.profiles
         SET avatar_path = $2
         WHERE id = $1
         RETURNING id, display_name, avatar_path, job_title, department, organization, phone, bio, preferences, created_at, updated_at`,
        [ctx.userId, avatarPath],
      );
      await appendAuditEvent(client, {
        ownerId: ctx.userId,
        actorId: ctx.userId,
        actorName: res.rows[0]!.display_name,
        actorRole: ctx.role,
        eventType: "profile.avatar_updated",
        summary: avatarPath ? "Updated investigator avatar photo" : "Removed investigator avatar",
      });
      return serializeProfile(res.rows[0]!);
    },
    pool,
  );
}
