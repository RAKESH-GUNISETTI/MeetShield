import { useEffect, useState, type FormEvent } from "react";
import { createFileRoute, Link, useRouter } from "@tanstack/react-router";
import { ArrowLeft, LoaderCircle } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PublicLanguageToggle } from "@/components/PublicLanguageToggle";
import { usePublicLanguage } from "@/hooks/use-public-language";
import { workspaceText, type WorkspaceCopyKey } from "@/lib/workspace-copy";

export const Route = createFileRoute("/reset-password")({
  head: () => ({
    meta: [
      { title: "Reset Password | MeetShield" },
      { name: "description", content: "Set a new password for your MeetShield account." },
      { property: "og:title", content: "Choose a new password | MeetShield" },
      { property: "og:description", content: "Set a new password for your MeetShield account." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: ResetPasswordPage,
});

function ResetPasswordPage() {
  const router = useRouter();
  const [recoveryReady, setRecoveryReady] = useState(false);
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [complete, setComplete] = useState(false);
  const [language, setLanguage] = usePublicLanguage();
  const [resetToken, setResetToken] = useState<string | null>(null);
  const text = (key: WorkspaceCopyKey) => workspaceText(language, key);

  useEffect(() => {
    document.title = `${workspaceText(language, "Reset Password")} | MeetShield`;
  }, [language]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const token = params.get("token")?.trim() || null;
    const errParam = params.get("error");
    if (errParam) {
      setResetToken(null);
      setRecoveryReady(false);
      setError(
        workspaceText(
          language,
          "This recovery link is missing or expired. Request a new one to continue.",
        ),
      );
      return;
    }
    setResetToken(token);
    setRecoveryReady(Boolean(token));
  }, [language]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    if (!resetToken) {
      setError(text("This recovery link is missing or expired. Request a new one to continue."));
      return;
    }
    if (password.length < 8 || password !== confirmation) {
      setError(
        password !== confirmation
          ? text("The passwords do not match.")
          : text("Use at least 8 characters."),
      );
      return;
    }
    setWorking(true);
    try {
      const res = await fetch("/api/auth/reset-password", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          newPassword: password,
          token: resetToken,
        }),
      });
      if (!res.ok) {
        setError(
          text("The password could not be updated. Request a new recovery link and try again."),
        );
        return;
      }
      setComplete(true);
      await router.invalidate();
    } catch {
      setError(
        text("The password could not be updated. Request a new recovery link and try again."),
      );
    } finally {
      setWorking(false);
    }
  }

  return (
    <main className="auth-screen flex min-h-screen items-center justify-center bg-background px-4 py-8 text-foreground">
      <div className="fixed right-4 top-4">
        <PublicLanguageToggle language={language} onLanguageChange={setLanguage} />
      </div>
      <section className="w-full max-w-[440px] rounded-md border border-border bg-card p-6 shadow-2xl sm:p-8">
        <div className="mb-7 flex items-center gap-3">
          <img src="/meetshield-logo.png" alt="" className="size-10 shrink-0 object-contain" />
          <div>
            <p className="font-semibold">MeetShield</p>
            <p className="mt-1 font-mono text-[10px] uppercase text-muted-foreground">
              {text("Account recovery")}
            </p>
          </div>
        </div>
        <h1 className="text-2xl font-semibold">{text("Choose a new password")}</h1>
        {complete ? (
          <div
            className="mt-5 rounded-md border border-primary/35 bg-primary/10 p-4 text-sm"
            role="status"
          >
            {text("Your password has been updated.")}{" "}
            <Link to="/" className="font-medium text-[var(--auth-link)] underline">
              {text("Return to MeetShield")}
            </Link>
            .
          </div>
        ) : recoveryReady ? (
          <form className="mt-6 space-y-4" onSubmit={(event) => void handleSubmit(event)}>
            <div className="space-y-2">
              <Label htmlFor="new-password">{text("New password")}</Label>
              <Input
                id="new-password"
                type="password"
                autoComplete="new-password"
                minLength={8}
                required
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="confirm-password">{text("Confirm new password")}</Label>
              <Input
                id="confirm-password"
                type="password"
                autoComplete="new-password"
                minLength={8}
                required
                value={confirmation}
                onChange={(event) => setConfirmation(event.target.value)}
              />
            </div>
            {error && (
              <p
                className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm"
                role="alert"
              >
                {error}
              </p>
            )}
            <Button className="h-11 w-full" type="submit" disabled={working}>
              {working && <LoaderCircle className="animate-spin" aria-hidden="true" />}
              {text("Update password")}
            </Button>
          </form>
        ) : (
          <p
            className="mt-4 rounded-md border border-primary/30 bg-primary/10 p-4 text-sm"
            role="alert"
          >
            {text("This recovery link is missing or expired. Request a new one to continue.")}
          </p>
        )}
        <Link
          to="/auth"
          className="mt-6 inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="size-4" aria-hidden="true" /> {text("Back to sign in")}
        </Link>
      </section>
    </main>
  );
}
