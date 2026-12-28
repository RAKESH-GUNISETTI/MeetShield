import { lazy, Suspense, useEffect, useState } from "react";
import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { ArrowRight, HardDrive, Lock, ShieldCheck, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { CaseInventoryPagination, CaseInventoryToolbar } from "@/components/CaseInventoryControls";
import { CaseStatusBadge } from "@/components/CaseStatusBadge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  clampCasePage,
  normalizeCasePage,
  normalizeCaseSearch,
  toCaseListUrlSearch,
  validateCaseListSearch,
} from "@/lib/case-list-state";
import { caseListQueryOptions, formatCaseReference } from "@/lib/meetshield-data";
import { extractExtendedProfile, formatNumber, formatTimestamp } from "@/lib/preferences";
import { hasPermission } from "@/lib/rbac";
import {
  getLocalizedRetentionPolicyLabel,
  workspaceText,
  type WorkspaceCopyKey,
} from "@/lib/workspace-copy";
import {
  loadWorkspaceVaultInventory,
  purgeRetainedMediaFromVault,
  type VaultCaseSummary,
} from "@/lib/vault-storage";

const BackgroundJobsPanel = lazy(() =>
  import("@/components/BackgroundJobsPanel").then((m) => ({ default: m.BackgroundJobsPanel })),
);

export const Route = createFileRoute("/_authenticated/retention")({
  head: () => ({
    meta: [
      { title: "Evidence Vault | MeetShield" },
      {
        name: "description",
        content: "Review PostgreSQL-backed retention policies and private artifact storage.",
      },
    ],
  }),
  validateSearch: (search: Record<string, unknown>) => validateCaseListSearch(search),
  loaderDeps: ({ search }) => search,
  loader: ({ context, deps }) =>
    context.queryClient.ensureQueryData(
      caseListQueryOptions(context.currentUser.id, {
        page: normalizeCasePage(deps.page),
        search: deps.q ?? "",
        status: deps.status ?? "ALL",
      }),
    ),
  component: RetentionConsolePage,
});

function RetentionConsolePage() {
  const { currentUser } = Route.useRouteContext();
  const routeSearch = Route.useSearch();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const relationalWritesAvailable = true;
  const [searchInput, setSearchInput] = useState(routeSearch.q ?? "");
  const search = routeSearch.q ?? "";
  const status = routeSearch.status ?? "ALL";
  const page = normalizeCasePage(routeSearch.page);

  const { data: casePage } = useSuspenseQuery(
    caseListQueryOptions(currentUser.id, { page, search, status }),
  );
  const ext = extractExtendedProfile(currentUser);
  const language = ext.preferences.language;
  const text = (key: WorkspaceCopyKey, values?: Record<string, string | number>) =>
    workspaceText(language, key, values);
  const canDelete = hasPermission(ext.role, "media:delete");
  const safePage = clampCasePage(page, casePage.count, casePage.pageSize);

  useEffect(() => {
    document.title = `${workspaceText(language, "Evidence Vault")} | MeetShield`;
  }, [language]);

  useEffect(() => {
    if (safePage !== page) {
      void navigate({
        to: "/retention",
        replace: true,
        search: toCaseListUrlSearch({ q: search, status, page: safePage }),
      });
    }
  }, [navigate, page, safePage, search, status]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const nextSearch = normalizeCaseSearch(searchInput);
      if (nextSearch !== search) {
        void navigate({
          to: "/retention",
          replace: true,
          search: toCaseListUrlSearch({ q: nextSearch, status, page: 0 }),
        });
      }
    }, 250);
    return () => window.clearTimeout(timer);
  }, [navigate, search, searchInput, status]);

  const inventoryQuery = useQuery({
    queryKey: [
      "meetshield",
      "vault-inventory",
      currentUser.id,
      casePage.rows.map((r) => r.id).join(","),
    ],
    queryFn: () => loadWorkspaceVaultInventory(currentUser.id, casePage.rows),
  });

  const rows = inventoryQuery.data ?? [];
  const totalBytes = rows.reduce((sum, item) => sum + item.retention.retainedMediaBytes, 0);
  const retainedCount = rows.filter((item) => Boolean(item.retention.retainedMediaPath)).length;
  const legalHoldCount = rows.filter((item) => item.retention.policy === "LEGAL_HOLD").length;

  async function handleQuickPurge(item: VaultCaseSummary) {
    if (!canDelete) {
      toast.error(text("Only Admin or Lead Investigator roles can purge retained media."));
      return;
    }
    try {
      await purgeRetainedMediaFromVault({
        userId: currentUser.id,
        caseId: item.caseId,
        currentState: item.retention,
        actorName: currentUser.email ?? "Investigator",
        actorRole: ext.role,
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["meetshield", "vault-inventory"] }),
        queryClient.invalidateQueries({
          queryKey: ["meetshield", "case-vault", currentUser.id, item.caseId],
        }),
      ]);
      void queryClient.invalidateQueries({ queryKey: ["meetshield", "dashboard"] });
      void queryClient.invalidateQueries({ queryKey: ["meetshield", "cases"] });
      toast.success(text("Retained media permanently purged from private vault."));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : text("Could not purge retained media."));
    }
  }

  return (
    <div className="space-y-8">
      <div className="flex min-w-0 flex-col justify-between gap-4 sm:flex-row sm:items-end">
        <div className="min-w-0">
          <p className="font-mono text-[10px] uppercase text-primary">
            {text("Governance / Storage & Retention")}
          </p>
          <h1 className="mt-2 break-words text-3xl font-semibold">
            {relationalWritesAvailable
              ? language === "es"
                ? "Conservación y custodia de evidencias"
                : "Retention & Custody Vault"
              : text("Media Retention Snapshot")}
          </h1>
          <p className="mt-2 max-w-2xl text-sm text-muted-foreground">
            {relationalWritesAvailable
              ? language === "es"
                ? "Políticas de retención y retención legal respaldadas por PostgreSQL y almacenamiento privado del servidor. La eliminación automática permanece desactivada por defecto."
                : "PostgreSQL-backed retention policies, Legal Hold protections, and private server storage artifacts. Destructive auto-expiry stays disabled unless explicitly enabled."
              : text(
                  "Review legacy retention metadata. Storage writes are disabled until relational, role-enforcing Cloud persistence is available; expiry is not scheduled.",
                )}
          </p>
        </div>
        <Button asChild variant="outline" className="w-full sm:w-auto">
          <Link to="/cases" className="justify-center">
            {text("Open case files")} <ArrowRight className="size-4" aria-hidden="true" />
          </Link>
        </Button>
      </div>

      {/* Storage Quota & Summary */}
      <section className="grid gap-4 sm:grid-cols-3">
        <div className="min-w-0 rounded-xl border border-border bg-card p-4 sm:p-5">
          <p className="font-mono text-[10px] uppercase text-muted-foreground">
            {language === "es"
              ? "Tamaño de artefactos retenidos (esta página)"
              : "Retained Artifact Size (this page)"}
          </p>
          <p className="mt-2 font-mono text-2xl font-semibold tabular-nums">
            {formatNumber(totalBytes / (1024 * 1024), language, {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2,
            })}{" "}
            MB
          </p>
          <p className="mt-3 text-xs text-muted-foreground">
            {language === "es"
              ? `Total en ${formatNumber(rows.length, language)} expedientes cargados (${formatNumber(casePage.count, language)} coincidentes) en public.media_artifact_blobs.`
              : `Sum across the ${formatNumber(rows.length, language)} loaded cases (${formatNumber(casePage.count, language)} matching) in PostgreSQL private storage (10 MiB cap per artifact).`}
          </p>
        </div>

        <div className="min-w-0 rounded-xl border border-border bg-card p-4 sm:p-5">
          <p className="font-mono text-[10px] uppercase text-muted-foreground">
            {language === "es"
              ? "Artefactos retenidos (esta página)"
              : "Retained Artifacts (this page)"}
          </p>
          <p className="mt-2 font-mono text-2xl font-semibold tabular-nums">
            {formatNumber(retainedCount, language)}
          </p>
          <p className="mt-3 text-xs text-muted-foreground">
            {language === "es"
              ? "Artefactos verificados con SHA-256 almacenados bajo FORCE RLS."
              : "SHA-256 verified artifacts stored in PostgreSQL under owner-scoped FORCE RLS."}
          </p>
        </div>

        <div className="min-w-0 rounded-xl border border-border bg-card p-4 sm:p-5">
          <p className="font-mono text-[10px] uppercase text-muted-foreground">
            {language === "es"
              ? "Retenciones legales activas (esta página)"
              : "Active Legal Holds (this page)"}
          </p>
          <p className="mt-2 font-mono text-2xl font-semibold tabular-nums">
            {formatNumber(legalHoldCount, language)}
          </p>
          <p className="mt-3 text-xs text-muted-foreground">
            {language === "es"
              ? "Los expedientes con retención legal bloquean la purga manual y automática."
              : "Legal Hold blocks both manual and scheduled purge workflows. Auto-expiry stays disabled by default."}
          </p>
        </div>
      </section>

      <CaseInventoryToolbar
        searchInput={searchInput}
        onSearchInputChange={setSearchInput}
        search={search}
        status={status}
        language={language}
        totalCount={casePage.count}
        sectionLabel="Retention inventory search and filters"
        onStatusChange={(nextStatus) => {
          void navigate({
            to: "/retention",
            replace: true,
            search: toCaseListUrlSearch({ q: search, status: nextStatus, page: 0 }),
          });
        }}
        onClearFilters={() => {
          setSearchInput("");
          void navigate({
            to: "/retention",
            replace: true,
            search: toCaseListUrlSearch({ q: "", status: "ALL", page: 0 }),
          });
        }}
      />

      {/* Inventory Table */}
      <section
        className="rounded-xl border border-border bg-card"
        aria-label={text("Case retention inventory")}
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-4 sm:px-6">
          <div className="flex items-center gap-2">
            <HardDrive className="size-4 shrink-0 text-primary" aria-hidden="true" />
            <h2 className="text-base font-semibold">{text("Case Retention Inventory")}</h2>
          </div>
          <span className="inline-flex items-center gap-1.5 font-mono text-[10px] uppercase text-chart-1">
            <Lock className="size-3 shrink-0" aria-hidden="true" />{" "}
            {relationalWritesAvailable
              ? language === "es"
                ? "RLS de PostgreSQL activo"
                : "PostgreSQL RLS enforced"
              : text("Owner scope configured; Cloud unverified")}
          </span>
        </div>

        {inventoryQuery.isLoading ? (
          <div
            className="space-y-3 p-6"
            role="status"
            aria-label={text("Loading retention inventory")}
          >
            <Skeleton className="h-12 w-full" aria-hidden="true" />
            <Skeleton className="h-12 w-full" aria-hidden="true" />
          </div>
        ) : inventoryQuery.isError ? (
          <div className="flex flex-col items-center px-6 py-14 text-center" role="alert">
            <h3 className="text-base font-semibold">
              {text("Could not load retention inventory")}
            </h3>
            <p className="mt-1 max-w-sm text-xs text-muted-foreground">
              {text("The retention inventory could not be loaded. Please try again.")}
            </p>
            <Button
              type="button"
              variant="outline"
              className="mt-4"
              onClick={() => void inventoryQuery.refetch()}
            >
              {text("Retry")}
            </Button>
          </div>
        ) : rows.length > 0 ? (
          <div className="divide-y divide-border">
            {rows.map((item) => (
              <div
                key={item.caseId}
                className="flex flex-col justify-between gap-4 px-6 py-4 sm:flex-row sm:items-center"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-[10px] text-muted-foreground">
                      {formatCaseReference(item.caseId)}
                    </span>
                    <Link
                      to="/cases/$caseId"
                      params={{ caseId: item.caseId }}
                      className="break-words text-sm font-medium hover:text-primary hover:underline"
                    >
                      {item.caseTitle}
                    </Link>
                    <CaseStatusBadge status={item.caseStatus} language={language} />
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {text("Policy: {policy}", {
                      policy: getLocalizedRetentionPolicyLabel(item.retention.policy, language),
                    })}{" "}
                    {item.retention.expiresAt && (
                      <span className="text-foreground">
                        ·{" "}
                        {text("Expires {date}", {
                          date: formatTimestamp(item.retention.expiresAt, {
                            language,
                            timezone: ext.preferences.timezone,
                            includeTime: false,
                          }),
                        })}
                      </span>
                    )}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2.5">
                  {item.retention.retainedMediaPath ? (
                    <>
                      <Badge
                        variant="outline"
                        className="border-chart-1/35 bg-chart-1/10 font-mono text-[10px] text-chart-1"
                      >
                        {formatNumber(item.retention.retainedMediaBytes / 1024, language, {
                          minimumFractionDigits: 1,
                          maximumFractionDigits: 1,
                        })}{" "}
                        {language === "es" ? "KB · retenido" : "KB · retained"}
                      </Badge>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={!canDelete || !relationalWritesAvailable}
                        onClick={() => void handleQuickPurge(item)}
                      >
                        <Trash2 className="size-3.5 text-destructive" aria-hidden="true" />
                        {text("Purge")}
                      </Button>
                    </>
                  ) : (
                    <Badge
                      variant="outline"
                      className="font-mono text-[10px] text-muted-foreground"
                    >
                      {language === "es" ? "Sin artefacto retenido" : "No retained artifact"}
                    </Badge>
                  )}
                  <Button asChild variant="outline" size="sm">
                    <Link to="/cases/$caseId" params={{ caseId: item.caseId }}>
                      {text("Manage")}
                    </Link>
                  </Button>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="flex flex-col items-center px-6 py-14 text-center">
            <ShieldCheck className="size-8 text-primary" aria-hidden="true" />
            <h3 className="mt-3 text-base font-semibold">
              {casePage.count === 0 && !search && status === "ALL"
                ? text("No case records in vault")
                : text("No matching cases")}
            </h3>
            <p className="mt-1 max-w-sm text-xs text-muted-foreground">
              {casePage.count === 0 && !search && status === "ALL"
                ? text(
                    "Create a case file to configure retention policies and manage evidence storage.",
                  )
                : text("Try another title or status filter.")}
            </p>
          </div>
        )}
      </section>

      <CaseInventoryPagination
        page={safePage}
        pageSize={casePage.pageSize}
        totalCount={casePage.count}
        language={language}
        onPageChange={(nextPage) => {
          void navigate({
            to: "/retention",
            replace: true,
            search: toCaseListUrlSearch({ q: search, status, page: nextPage }),
          });
        }}
      />

      {relationalWritesAvailable && canDelete && (
        <Suspense fallback={<Skeleton className="h-44 w-full rounded-xl" aria-hidden="true" />}>
          <BackgroundJobsPanel language={language} timezone={ext.preferences.timezone} />
        </Suspense>
      )}
    </div>
  );
}
