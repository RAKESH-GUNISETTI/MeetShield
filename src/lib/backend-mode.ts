import { queryOptions } from "@tanstack/react-query";
import { createServerFn } from "@tanstack/react-start";

export type MeetShieldBackendMode = "postgres";

export interface BackendCapabilities {
  backendMode: MeetShieldBackendMode;
  relationalWorkflowWritesAvailable: true;
  emailRecoveryConfigured?: boolean | undefined;
  googleOAuthConfigured?: boolean | undefined;
}

let activeCapabilities: BackendCapabilities = {
  backendMode: "postgres",
  relationalWorkflowWritesAvailable: true,
  emailRecoveryConfigured: false,
  googleOAuthConfigured: false,
};
let capabilitiesPromise: Promise<BackendCapabilities> | null = null;

export function getActiveBackendMode(): MeetShieldBackendMode {
  return "postgres";
}

export function isPostgresBackendActive(): true {
  return true;
}

export function isRelationalWorkflowWritesAvailable(): true {
  return true;
}

export function setActiveBackendCapabilities(capabilities: BackendCapabilities): void {
  activeCapabilities = capabilities;
  capabilitiesPromise = null;
}

export const getBackendCapabilitiesServerFn = createServerFn({ method: "GET" }).handler(
  async (): Promise<BackendCapabilities> => {
    const [{ isEmailTransportConfigured }, { isGoogleOAuthConfigured }] = await Promise.all([
      import("../../server/auth/email-transport"),
      import("../../server/auth/auth"),
    ]);
    const capabilities: BackendCapabilities = {
      backendMode: "postgres",
      relationalWorkflowWritesAvailable: true,
      emailRecoveryConfigured: isEmailTransportConfigured(),
      googleOAuthConfigured: isGoogleOAuthConfigured(),
    };
    activeCapabilities = capabilities;
    return capabilities;
  },
);

export async function ensureBackendCapabilities(): Promise<BackendCapabilities> {
  if (typeof window === "undefined") {
    try {
      const caps = await getBackendCapabilitiesServerFn();
      activeCapabilities = caps;
      return caps;
    } catch {
      return activeCapabilities;
    }
  }
  if (!capabilitiesPromise) {
    capabilitiesPromise = getBackendCapabilitiesServerFn()
      .then((caps) => {
        activeCapabilities = caps;
        return caps;
      })
      .catch(() => activeCapabilities);
  }
  return capabilitiesPromise;
}

export function backendCapabilitiesQueryOptions() {
  return queryOptions({
    queryKey: ["meetshield", "backend-capabilities"] as const,
    staleTime: Infinity,
    gcTime: Infinity,
    queryFn: ensureBackendCapabilities,
  });
}
