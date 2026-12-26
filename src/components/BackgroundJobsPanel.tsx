import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Activity, DatabaseBackup, RefreshCw, RotateCcw, ShieldCheck, XCircle } from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  pgCancelBackgroundJobServerFn,
  pgEnqueueBackgroundJobServerFn,
  pgGetBackgroundJobsServerFn,
  pgRequeueBackgroundJobServerFn,
} from "@/lib/postgres-workflows";
import { formatTimestamp, type SupportedLanguage } from "@/lib/preferences";

function jobStatusClass(status: string): string {
  switch (status) {
    case "SUCCEEDED":
      return "border-chart-1/35 bg-chart-1/10 text-chart-1";
    case "RUNNING":
    case "PENDING":
      return "border-primary/35 bg-primary/10 text-primary";
    case "SKIPPED":
    case "CANCELLED":
      return "border-border bg-muted/40 text-muted-foreground";
    case "FAILED":
    case "DEAD_LETTER":
      return "border-destructive/35 bg-destructive/10 text-destructive";
    default:
      return "border-border text-muted-foreground";
  }
}

export function BackgroundJobsPanel({
  language,
  timezone,
}: {
  language: SupportedLanguage;
  timezone: string;
}) {
  const es = language === "es";
  const queryClient = useQueryClient();
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const jobsQuery = useQuery({
    queryKey: ["meetshield", "pg-background-jobs"],
    queryFn: () => pgGetBackgroundJobsServerFn(),
    refetchInterval: 15_000,
  });

  async function enqueue(
    jobType: "storage.consistency_check" | "retention.expiry_scan" | "backup.orchestrate",
  ) {
    setBusyKey(`enqueue:${jobType}`);
    try {
      await pgEnqueueBackgroundJobServerFn({ data: { jobType } });
      await queryClient.invalidateQueries({ queryKey: ["meetshield", "pg-background-jobs"] });
      toast.success(es ? `Trabajo en cola: ${jobType}` : `Enqueued background job: ${jobType}`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not enqueue job.");
    } finally {
      setBusyKey(null);
    }
  }

  async function cancel(jobId: string) {
    setBusyKey(`cancel:${jobId}`);
    try {
      await pgCancelBackgroundJobServerFn({ data: { jobId } });
      await queryClient.invalidateQueries({ queryKey: ["meetshield", "pg-background-jobs"] });
      toast.success(es ? "Trabajo cancelado." : "Background job cancelled.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not cancel job.");
    } finally {
      setBusyKey(null);
    }
  }

  async function requeue(jobId: string) {
    setBusyKey(`requeue:${jobId}`);
    try {
      await pgRequeueBackgroundJobServerFn({ data: { jobId } });
      await queryClient.invalidateQueries({ queryKey: ["meetshield", "pg-background-jobs"] });
      toast.success(es ? "Trabajo reencolado." : "Background job requeued.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not requeue job.");
    } finally {
      setBusyKey(null);
    }
  }

  const summary = jobsQuery.data;

  return (
    <section
      className="rounded-xl border border-border bg-card"
      aria-label={es ? "Cola de trabajos en segundo plano" : "Background job queue"}
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-4 sm:px-6">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Activity className="size-4 shrink-0 text-primary" aria-hidden="true" />
            <h2 className="text-base font-semibold">
              {es ? "Operaciones y cola de trabajos" : "Background Jobs & Storage Integrity"}
            </h2>
            {summary && (
              <>
                <Badge variant="outline" className="font-mono text-[10px] uppercase">
                  {summary.storageBackend}
                </Badge>
                <Badge
                  variant="outline"
                  className={
                    summary.retentionDeletionEnabled
                      ? "border-chart-2/35 bg-chart-2/10 font-mono text-[10px] uppercase text-chart-2"
                      : "border-chart-1/35 bg-chart-1/10 font-mono text-[10px] uppercase text-chart-1"
                  }
                >
                  {summary.retentionDeletionEnabled
                    ? es
                      ? "Auto-purga: ACTIVA"
                      : "Auto-purge: ENABLED"
                    : es
                      ? "Auto-purga: PAUSADA"
                      : "Auto-purge: SAFE OFF"}
                </Badge>
              </>
            )}
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            {es
              ? "Ejecución duradera en PostgreSQL mediante trabajadores independientes. La eliminación automática permanece desactivada por defecto."
              : "Durable PostgreSQL job queue processed by standalone workers. Destructive expiry deletion stays disabled unless explicitly enabled."}
          </p>
        </div>

        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busyKey !== null}
            onClick={() => void enqueue("storage.consistency_check")}
          >
            <ShieldCheck className="size-3.5" aria-hidden="true" />
            {es ? "Auditar almacenamiento" : "Queue consistency check"}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busyKey !== null}
            onClick={() => void enqueue("retention.expiry_scan")}
          >
            <Activity className="size-3.5" aria-hidden="true" />
            {es ? "Escanear vencimientos" : "Queue expiry scan"}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busyKey !== null}
            onClick={() => void enqueue("backup.orchestrate")}
          >
            <DatabaseBackup className="size-3.5" aria-hidden="true" />
            {es ? "Respaldar" : "Queue backup"}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => void jobsQuery.refetch()}
            aria-label={es ? "Actualizar trabajos" : "Refresh jobs"}
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
          </Button>
        </div>
      </div>

      {summary && (
        <div className="grid grid-cols-2 gap-3 border-b border-border bg-muted/15 px-4 py-3 text-xs sm:grid-cols-4 lg:grid-cols-7 sm:px-6">
          {(
            [
              "PENDING",
              "RUNNING",
              "SUCCEEDED",
              "FAILED",
              "DEAD_LETTER",
              "SKIPPED",
              "CANCELLED",
            ] as const
          ).map((status) => (
            <div key={status} className="rounded-md border border-border/70 bg-background/60 p-2">
              <p className="font-mono text-[10px] uppercase text-muted-foreground">{status}</p>
              <p className="mt-1 font-mono text-base font-semibold tabular-nums">
                {summary.counts[status]}
              </p>
            </div>
          ))}
        </div>
      )}

      {jobsQuery.isError ? (
        <p className="px-6 py-8 text-center text-xs text-destructive" role="alert">
          {es
            ? "No se pudo cargar la cola de trabajos."
            : "Could not load background job status from PostgreSQL."}
        </p>
      ) : !summary || summary.recentJobs.length === 0 ? (
        <p className="px-6 py-8 text-center text-xs text-muted-foreground">
          {es
            ? "No hay trabajos registrados en la cola todavía."
            : "No background jobs recorded yet. Queue a storage consistency check to inspect artifact integrity."}
        </p>
      ) : (
        <div className="divide-y divide-border">
          {summary.recentJobs.map((job) => {
            const canCancel = job.status === "PENDING" || job.status === "FAILED";
            const canRequeue =
              job.status === "FAILED" ||
              job.status === "DEAD_LETTER" ||
              job.status === "CANCELLED" ||
              job.status === "SKIPPED";
            return (
              <div
                key={job.id}
                className="flex flex-col justify-between gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:px-6"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-xs font-medium">{job.job_type}</span>
                    <Badge
                      variant="outline"
                      className={`font-mono text-[10px] ${jobStatusClass(job.status)}`}
                    >
                      {job.status}
                    </Badge>
                    <span className="font-mono text-[10px] text-muted-foreground">
                      {job.attempt_count}/{job.max_attempts}
                    </span>
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    {formatTimestamp(job.created_at ?? job.run_after, { language, timezone })}
                    {job.last_error ? ` · ${job.last_error}` : ""}
                  </p>
                </div>

                <div className="flex shrink-0 flex-wrap gap-2">
                  {canCancel && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busyKey !== null}
                      onClick={() => void cancel(job.id)}
                    >
                      <XCircle className="size-3.5" aria-hidden="true" />
                      {es ? "Cancelar" : "Cancel"}
                    </Button>
                  )}
                  {canRequeue && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busyKey !== null}
                      onClick={() => void requeue(job.id)}
                    >
                      <RotateCcw className="size-3.5" aria-hidden="true" />
                      {es ? "Reencolar" : "Requeue"}
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
