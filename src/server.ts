import "./lib/error-capture";

import { consumeLastCapturedError } from "./lib/error-capture";
import { renderErrorPage } from "./lib/error-page";

type ServerEntry = {
  fetch: (request: Request, env: unknown, ctx: unknown) => Promise<Response> | Response;
};

let serverEntryPromise: Promise<ServerEntry> | undefined;

async function getServerEntry(): Promise<ServerEntry> {
  if (!serverEntryPromise) {
    serverEntryPromise = import("@tanstack/react-start/server-entry").then(
      (m) => (m.default ?? m) as ServerEntry,
    );
  }
  return serverEntryPromise;
}

// h3 swallows in-handler throws into a normal 500 Response with body
// {"unhandled":true,"message":"HTTPError"} — try/catch alone never fires for those.
async function normalizeCatastrophicSsrResponse(response: Response): Promise<Response> {
  if (response.status < 500) return response;
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return response;

  const body = await response.clone().text();
  if (!isH3SwallowedErrorBody(body)) return response;

  console.error(consumeLastCapturedError() ?? new Error(`h3 swallowed SSR error: ${body}`));
  return new Response(renderErrorPage(), {
    status: 500,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function isH3SwallowedErrorBody(body: string): boolean {
  try {
    const payload = JSON.parse(body) as { unhandled?: unknown; message?: unknown };
    return payload.unhandled === true && payload.message === "HTTPError";
  } catch {
    return false;
  }
}

function createScriptNonce(): string {
  return crypto.randomUUID().replaceAll("-", "");
}

async function withSecurityHeaders(response: Response): Promise<Response> {
  const headers = new Headers(response.headers);
  const isHtml = headers.get("content-type")?.includes("text/html") ?? false;
  const scriptNonce = isHtml ? createScriptNonce() : null;
  if (!headers.has("x-content-type-options")) headers.set("x-content-type-options", "nosniff");
  if (!headers.has("x-frame-options")) headers.set("x-frame-options", "DENY");
  if (!headers.has("referrer-policy"))
    headers.set("referrer-policy", "strict-origin-when-cross-origin");
  if (!headers.has("permissions-policy")) {
    headers.set(
      "permissions-policy",
      "camera=(self), microphone=(self), display-capture=(self), geolocation=()",
    );
  }
  if (!headers.has("content-security-policy")) {
    headers.set(
      "content-security-policy",
      [
        "default-src 'self'",
        "base-uri 'none'",
        "frame-ancestors 'none'",
        "object-src 'none'",
        scriptNonce
          ? `script-src 'self' 'wasm-unsafe-eval' 'nonce-${scriptNonce}'`
          : "script-src 'self' 'wasm-unsafe-eval'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "font-src 'self' https://fonts.gstatic.com data:",
        "connect-src 'self' blob: data:",
        "media-src 'self' blob:",
        "worker-src 'self' blob:",
      ].join("; "),
    );
  }
  let body: BodyInit | null = response.body;
  if (isHtml && scriptNonce) {
    const html = await response.clone().text();
    body = html.replaceAll("<script", `<script nonce="${scriptNonce}"`);
  }
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

const PROTECTED_PAGE_PREFIXES = ["/dashboard", "/cases", "/retention", "/profile", "/settings"];

function isProtectedPagePath(pathname: string): boolean {
  const clean = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  return PROTECTED_PAGE_PREFIXES.some(
    (prefix) => clean === prefix || clean.startsWith(`${prefix}/`),
  );
}

function hasBetterAuthSessionCookie(cookieHeader: string | null): boolean {
  if (!cookieHeader) return false;
  return /(?:^|;\s*)(?:__Secure-)?better-auth\.session_token=[^;\s]+/.test(cookieHeader);
}

// Hosting compresses every response at the edge. Never compress a body (gzip, brotli,
// CompressionStream) or set content-encoding here or in a server route: the body gets encoded
// twice and renders garbled.
export default {
  async fetch(request: Request, env: unknown, ctx: unknown) {
    try {
      const url = new URL(request.url);
      if (
        (request.method === "GET" || request.method === "HEAD") &&
        isProtectedPagePath(url.pathname) &&
        !hasBetterAuthSessionCookie(request.headers.get("cookie"))
      ) {
        const redirectTarget = new URL("/auth", url.origin);
        const nextPath = `${url.pathname}${url.search}`;
        if (nextPath && nextPath.startsWith("/") && !nextPath.startsWith("//")) {
          redirectTarget.searchParams.set("next", nextPath);
        }
        return await withSecurityHeaders(
          new Response(null, {
            status: 302,
            headers: {
              location: `${redirectTarget.pathname}${redirectTarget.search}`,
              "cache-control": "no-store",
            },
          }),
        );
      }
      const handler = await getServerEntry();
      const response = await handler.fetch(request, env, ctx);
      const normalized = await normalizeCatastrophicSsrResponse(response);
      return await withSecurityHeaders(normalized);
    } catch (error) {
      console.error(error);
      return await withSecurityHeaders(
        new Response(renderErrorPage(), {
          status: 500,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
      );
    }
  },
};
