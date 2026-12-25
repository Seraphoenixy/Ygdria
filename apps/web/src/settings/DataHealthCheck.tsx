import { useMutation, useQuery } from "@tanstack/react-query";
import { CircleCheck, TriangleAlert } from "lucide-react";
import type { YgdriaClient } from "@ygdria/api-client";
import { dataHealthReportSchema, type DataHealthReport } from "@ygdria/contracts";
import { t, type Locale } from "@ygdria/workspace-ui/i18n";

function running(status?: string) {
  return status === "queued" || status === "running";
}

export function useDataHealth(client: YgdriaClient) {
  const status = useQuery({
    queryKey: ["maintenance-status", client.getServerUrl()],
    queryFn: () => client.maintenanceStatus(),
    refetchInterval: (query) => (running(query.state.data?.task?.status) ? 1000 : false),
    retry: 1,
  });
  const start = useMutation({
    mutationFn: () => client.startHealthCheck(),
    onSettled: async () => {
      await status.refetch();
    },
  });
  const task = status.data?.task;
  const check = task?.kind === "health-check" ? task : null;
  const expired = start.isSuccess && start.data.id !== task?.id;
  const busy = start.isPending || running(task?.status);
  return { status, start, check, busy, expired };
}

export function DataHealthCheck({
  locale,
  health,
  maintaining,
}: {
  locale: Locale;
  health: ReturnType<typeof useDataHealth>;
  maintaining?: boolean;
}) {
  const { status, start, check, busy, expired } = health;
  const pending = start.isPending || running(check?.status);
  const report =
    check?.status === "succeeded"
      ? dataHealthReportSchema.safeParse(check.result?.health).data
      : undefined;
  const failed =
    start.isError || check?.status === "failed" || (check?.status === "succeeded" && !report);
  const refresh = status.isError;
  const action = refresh
    ? "healthRefresh"
    : pending
      ? "healthRunning"
      : check
        ? "healthAgain"
        : "healthStart";

  return (
    <section id="settings-health" className="settings-section">
      <h3>{t(locale, "dataHealth")}</h3>
      <div className="settings-card">
        <div className="settings-row">
          <div>
            <p>{t(locale, "healthHint")}</p>
            {!pending && (busy || maintaining) && <p role="status">{t(locale, "healthBusy")}</p>}
          </div>
          <button
            className="settings-action"
            type="button"
            disabled={refresh ? status.isFetching : status.isPending || maintaining || busy}
            onClick={() => (refresh ? void status.refetch() : start.mutate())}
          >
            {t(locale, action)}
          </button>
        </div>
        {refresh || ((expired || failed) && !busy) ? (
          <p className="settings-alert" role="alert">
            {t(locale, refresh ? "healthStatusFailed" : expired ? "healthExpired" : "healthFailed")}
          </p>
        ) : !pending && report && check?.completedAt ? (
          <HealthResult locale={locale} report={report} completedAt={check.completedAt} />
        ) : null}
      </div>
    </section>
  );
}

function HealthResult({
  locale,
  report,
  completedAt,
}: {
  locale: Locale;
  report: DataHealthReport;
  completedAt: number;
}) {
  const metrics = [
    ["healthNotes", report.notes],
    ["healthRevisions", report.revisions],
    ["healthPlacements", report.placements],
    ["healthIndexed", report.indexedNotes],
    ["healthAttachments", report.attachments],
  ] as const;
  const date = new Date(completedAt);
  return (
    <div className="health-result" role="status">
      <div className="health-summary">
        {report.issues.length ? (
          <strong className="has-issues">
            <TriangleAlert size={16} aria-hidden />
            {t(locale, "healthProblems", { count: String(report.issues.length) })}
          </strong>
        ) : (
          <strong>
            <CircleCheck size={16} aria-hidden />
            {t(locale, "healthOk")}
          </strong>
        )}
        <time dateTime={date.toISOString()}>{date.toLocaleString(locale)}</time>
      </div>
      <dl>
        {metrics.map(([key, value]) => (
          <div key={key}>
            <dt>{t(locale, key)}</dt>
            <dd>{value.toLocaleString(locale)}</dd>
          </div>
        ))}
      </dl>
      {report.protectedNotes > 0 && (
        <p>{t(locale, "healthSkipped", { count: String(report.protectedNotes) })}</p>
      )}
      {report.issues.length > 0 && (
        <>
          <ul>
            {report.issues.map(({ kind, count }) => (
              <li key={kind}>
                <span>{t(locale, `health.${kind}`)}</span>
                <b>{count.toLocaleString(locale)}</b>
              </li>
            ))}
          </ul>
          <p>{t(locale, "healthDetails")}</p>
        </>
      )}
    </div>
  );
}
