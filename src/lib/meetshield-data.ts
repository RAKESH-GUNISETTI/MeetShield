import { queryOptions } from "@tanstack/react-query";

import {
  pgCreateCaseServerFn,
  pgGetCaseDetailServerFn,
  pgGetDashboardServerFn,
  pgGetSessionAndProfileServerFn,
  pgListCasesServerFn,
  pgSaveProfileSettingsServerFn,
  pgUpdateAvatarPathServerFn,
  pgUpdateCaseServerFn,
} from "@/lib/postgres-workflows";
import type { ExtendedProfileMetadata } from "@/lib/preferences";
import { CaseInputSchema, ProfileSettingsSchema, enforceRateLimit } from "@/lib/security";

export const CASE_STATUSES = ["OPEN", "ANALYZING", "PENDING_REVIEW", "CLOSED"] as const;
export type CaseStatus = (typeof CASE_STATUSES)[number];
export type CaseStatusFilter = CaseStatus | "ALL";

export type CaseRecord = {
  id: string;
  owner_id: string;
  title: string;
  source_context: string;
  status: CaseStatus;
  created_at: string;
  updated_at: string;
};

export type ProfileRecord = {
  id: string;
  display_name: string;
  avatar_path: string | null;
  created_at: string;
  updated_at: string;
};

export type CaseActivityRecord = {
  id: string;
  case_id: string;
  actor_id: string | null;
  event_type: "case.created" | "case.updated";
  details: Record<string, unknown>;
  created_at: string;
};

export function dashboardQueryOptions(userId: string) {
  return queryOptions({
    queryKey: ["meetshield", "dashboard", userId],
    staleTime: 60_000,
    queryFn: () => pgGetDashboardServerFn(),
  });
}

export function caseListQueryOptions(
  userId: string,
  filters: { page: number; search: string; status: CaseStatusFilter },
) {
  return queryOptions({
    queryKey: ["meetshield", "cases", userId, filters],
    staleTime: 60_000,
    placeholderData: (previousData) => previousData,
    queryFn: () => pgListCasesServerFn({ data: filters }),
  });
}

export function caseDetailQueryOptions(userId: string, caseId: string) {
  return queryOptions({
    queryKey: ["meetshield", "case-detail", userId, caseId],
    staleTime: 60_000,
    queryFn: () => pgGetCaseDetailServerFn({ data: { caseId } }),
  });
}

export function profileQueryOptions(userId: string) {
  return queryOptions({
    queryKey: ["meetshield", "profile", userId],
    staleTime: 60_000,
    queryFn: async () => {
      const res = await pgGetSessionAndProfileServerFn();
      return res.profile as ProfileRecord;
    },
  });
}

export async function createCase(input: { title: string; sourceContext: string }) {
  enforceRateLimit("case:create", 20, 60_000);
  const parsed = CaseInputSchema.parse(input);
  return pgCreateCaseServerFn({ data: parsed });
}

export async function updateCase(
  caseId: string,
  changes: Partial<Pick<CaseRecord, "title" | "source_context">>,
) {
  enforceRateLimit(`case:update:${caseId}`, 40, 60_000);
  return pgUpdateCaseServerFn({ data: { caseId, ...changes } });
}

export async function updateAvatarPath(userId: string, avatarPath: string | null) {
  enforceRateLimit(`profile:avatar:${userId}`, 15, 60_000);
  return pgUpdateAvatarPathServerFn({ data: { avatarPath } });
}

export async function saveExtendedProfile(
  userId: string,
  input: { displayName: string } & Omit<ExtendedProfileMetadata, "badgeId" | "role">,
) {
  enforceRateLimit(`profile:save:${userId}`, 20, 60_000);
  const parsed = ProfileSettingsSchema.parse(input);
  const res = await pgSaveProfileSettingsServerFn({ data: parsed });
  return {
    profile: res.profile as ProfileRecord,
    user: res.user,
  };
}

export function formatCaseReference(caseId: string) {
  return `MS-${caseId.replaceAll("-", "").slice(0, 8).toUpperCase()}`;
}

export function caseStatusLabel(status: CaseStatus) {
  switch (status) {
    case "OPEN":
      return "Open";
    case "ANALYZING":
      return "Analyzing";
    case "PENDING_REVIEW":
      return "Pending review";
    case "CLOSED":
      return "Closed";
  }
}
