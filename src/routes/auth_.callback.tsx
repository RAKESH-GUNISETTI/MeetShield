import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { ArrowLeft, LoaderCircle } from "lucide-react";

import { Button } from "@/components/ui/button";
import { AUTH_USER_QUERY_KEY } from "@/lib/auth-profile";
import { pgGetSessionAndProfileServerFn } from "@/lib/postgres-workflows";
import { PublicLanguageToggle } from "@/components/PublicLanguageToggle";
import { usePublicLanguage } from "@/hooks/use-public-language";
import { workspaceText, type WorkspaceCopyKey } from "@/lib/workspace-copy";

export const Route = createFileRoute("/auth_/callback")({
  head: () => ({
    meta: [{ title: "Sign In | MeetShield" }],
  }),
  component: AuthCallbackPage,
});

function AuthCallbackPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [errorMessage, setErrorMessage] = useState("");
  const [working, setWorking] = useState(true);
  const [language, setLanguage] = usePublicLanguage();
  const text = (key: WorkspaceCopyKey) => workspaceText(language, key);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const query = new URLSearchParams(window.location.search);
        const oauthError = query.get("error_description") || query.get("error");
        if (oauthError) {
          throw new Error(
            /access_denied|cancel|denied/i.test(oauthError)
              ? workspaceText(language, "Google sign-in was cancelled or permission was denied.")
              : workspaceText(language, "Google sign-in could not be completed."),
          );
        }
        const sessionRes = await pgGetSessionAndProfileServerFn();
        queryClient.setQueryData(AUTH_USER_QUERY_KEY, sessionRes.user);
        if (active) void navigate({ to: "/", replace: true });
      } catch (error) {
        if (active) {
          setErrorMessage(
            error instanceof Error
              ? error.message
              : workspaceText(language, "Google sign-in could not be completed."),
          );
          setWorking(false);
        }
      }
    })();
    return () => {
      active = false;
    };
  }, [navigate, queryClient, language]);

  return (
    <main className="auth-screen flex min-h-screen items-center justify-center bg-background px-4 py-8 text-foreground">
      <div className="fixed right-4 top-4">
        <PublicLanguageToggle language={language} onLanguageChange={setLanguage} />
      </div>
      <section className="w-full max-w-[440px] rounded-md border border-border bg-card p-6 text-center shadow-2xl sm:p-8">
        <img src="/meetshield-logo.png" alt="" className="mx-auto size-10 object-contain" />
        <h1 className="mt-5 text-2xl font-semibold">{text("Completing secure sign-in")}</h1>
        {working ? (
          <p
            className="mt-4 inline-flex items-center gap-2 text-sm text-muted-foreground"
            role="status"
          >
            <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
            {text("Checking Google authorization…")}
          </p>
        ) : (
          <>
            <p
              className="mt-4 rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm"
              role="alert"
            >
              {errorMessage}
            </p>
            <Button asChild className="mt-5 w-full">
              <Link to="/auth">
                <ArrowLeft className="size-4" aria-hidden="true" />
                {text("Back to sign in")}
              </Link>
            </Button>
          </>
        )}
      </section>
    </main>
  );
}
