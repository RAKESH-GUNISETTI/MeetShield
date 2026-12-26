import { queryOptions } from "@tanstack/react-query";

import { pgGetSessionAndProfileServerFn } from "@/lib/postgres-workflows";

export interface MeetShieldAuthUser {
  id: string;
  email?: string | null | undefined;
  aud?: string | undefined;
  created_at?: string | undefined;
  app_metadata?: Record<string, unknown> | undefined;
  user_metadata?: Record<string, unknown> | undefined;
}

export const AUTH_USER_QUERY_KEY = ["meetshield", "auth-user"] as const;

export function authUserQueryOptions() {
  return queryOptions({
    queryKey: AUTH_USER_QUERY_KEY,
    staleTime: 60_000,
    gcTime: 5 * 60_000,
    retry: false,
    queryFn: async (): Promise<MeetShieldAuthUser> => {
      const result = await pgGetSessionAndProfileServerFn();
      return result.user;
    },
  });
}
