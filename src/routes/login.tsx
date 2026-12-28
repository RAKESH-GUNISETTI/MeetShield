import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/login")({
  beforeLoad: ({ search }) => {
    const raw = search as Record<string, unknown>;
    throw redirect({
      to: "/auth",
      search: {
        mode: raw["mode"] === "signup" ? "signup" : "signin",
        ...(typeof raw["next"] === "string" && raw["next"].startsWith("/")
          ? { next: raw["next"] }
          : {}),
      },
      statusCode: 307,
    });
  },
  component: () => null,
});
