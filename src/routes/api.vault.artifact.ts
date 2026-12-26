import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/vault/artifact")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        try {
          const url = new URL(request.url);
          const caseId = url.searchParams.get("caseId") ?? "";
          const key = url.searchParams.get("key") ?? "";
          if (!caseId || !key) {
            return new Response(JSON.stringify({ error: "caseId and key are required." }), {
              status: 400,
              headers: { "content-type": "application/json" },
            });
          }

          const [{ requireAuthenticatedContext }, { readOwnedPrivateArtifact }] = await Promise.all(
            [
              import("../../server/auth/auth"),
              import("../../server/repositories/retention.repository"),
            ],
          );
          const ctx = await requireAuthenticatedContext(request.headers);
          const artifact = await readOwnedPrivateArtifact(ctx, caseId, key);

          return new Response(Buffer.from(artifact.bytes), {
            status: 200,
            headers: {
              "content-type": artifact.mimeType || "application/octet-stream",
              "content-disposition": `attachment; filename="${artifact.originalName.replaceAll('"', "")}"`,
              "x-content-type-options": "nosniff",
              "x-meetshield-sha256": artifact.sha256,
              "cache-control": "private, no-store",
            },
          });
        } catch (error) {
          const msg = error instanceof Error ? error.message : "Unauthorized";
          const status = /unauthorized/i.test(msg)
            ? 401
            : /integrity verification failed|sha-256 mismatch/i.test(msg)
              ? 500
              : 404;
          return new Response(JSON.stringify({ error: msg }), {
            status,
            headers: { "content-type": "application/json" },
          });
        }
      },
    },
  },
});
