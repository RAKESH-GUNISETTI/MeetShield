import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/signup")({
  beforeLoad: ({ search }) => {
    const raw = search as Record<string, unknown>;
    throw redirect({
      to: "/auth",
      search: {
        mode: "signup",
        ...(typeof raw["next"] === "string" && raw["next"].startsWith("/")
          ? { next: raw["next"] }
          : {}),
      },
      statusCode: 307,
    });
  },
  component: () => null,
});
