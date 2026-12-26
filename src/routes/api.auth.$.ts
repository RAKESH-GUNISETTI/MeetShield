import { createFileRoute } from "@tanstack/react-router";
import { RateLimitError, enforceRateLimit } from "@/lib/security";

function clientRateKey(request: Request, action: string): string {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  const ip =
    forwarded ||
    request.headers.get("x-real-ip")?.trim() ||
    request.headers.get("cf-connecting-ip")?.trim() ||
    "local";
  return `auth:${action}:${ip}`;
}

async function handleAuthRequest(request: Request): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  if (request.method === "POST" && pathname.endsWith("/request-password-reset")) {
    try {
      enforceRateLimit(clientRateKey(request, "reset-req"), 5, 60_000);
    } catch (err) {
      if (err instanceof RateLimitError) {
        return new Response(JSON.stringify({ error: err.message }), {
          status: 429,
          headers: {
            "content-type": "application/json",
            "retry-after": String(Math.ceil(err.retryAfterMs / 1000)),
          },
        });
      }
      throw err;
    }
    const { isEmailTransportConfigured } = await import("../../server/auth/email-transport");
    if (!isEmailTransportConfigured()) {
      return new Response(
        JSON.stringify({
          error:
            "Password recovery email transport is not configured. Contact your administrator or change your password in Settings after signing in.",
        }),
        { status: 503, headers: { "content-type": "application/json" } },
      );
    }
  }

  if (request.method === "POST" && pathname.endsWith("/reset-password")) {
    try {
      enforceRateLimit(clientRateKey(request, "reset-submit"), 10, 60_000);
    } catch (err) {
      if (err instanceof RateLimitError) {
        return new Response(JSON.stringify({ error: err.message }), {
          status: 429,
          headers: {
            "content-type": "application/json",
            "retry-after": String(Math.ceil(err.retryAfterMs / 1000)),
          },
        });
      }
      throw err;
    }
  }

  try {
    const { getMeetShieldAuth } = await import("../../server/auth/auth");
    const auth = getMeetShieldAuth();
    return await auth.handler(request);
  } catch (error) {
    const raw = error instanceof Error ? `${error.name} ${error.message}` : String(error);
    const causeMsg =
      error &&
      typeof error === "object" &&
      "cause" in error &&
      (error as { cause?: unknown }).cause instanceof Error
        ? (error as { cause: Error }).cause.message
        : "";
    const combined = `${raw} ${causeMsg}`;
    const isDbUnavailable =
      /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|57P03|connection terminated|Database schema mismatch/i.test(
        combined,
      );
    if (isDbUnavailable) {
      return new Response(
        JSON.stringify({
          code: "DATABASE_UNAVAILABLE",
          error:
            "Authentication database is currently unavailable. Ensure PostgreSQL is running and migrations are applied, then try again.",
        }),
        {
          status: 503,
          headers: { "content-type": "application/json", "cache-control": "no-store" },
        },
      );
    }
    console.error("[MeetShield auth handler error]", error);
    return new Response(
      JSON.stringify({
        code: "AUTH_ERROR",
        error: "Authentication service encountered an unexpected error. Please try again.",
      }),
      { status: 500, headers: { "content-type": "application/json", "cache-control": "no-store" } },
    );
  }
}

export const Route = createFileRoute("/api/auth/$")({
  server: {
    handlers: {
      GET: ({ request }) => handleAuthRequest(request),
      POST: ({ request }) => handleAuthRequest(request),
    },
  },
});
