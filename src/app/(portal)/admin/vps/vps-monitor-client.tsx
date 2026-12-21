"use client";

import { useCallback, useEffect, useState } from "react";
import { fmtDate } from "@/lib/format";
import type { VpsMetricsSnapshot } from "@/lib/admin/vps-metrics";
import type {
  CapacityMonitoringSummary,
  CurrentCapacitySeverity,
  MonitoredCapacity,
  VpsAlertConfig,
  VpsAlertState,
} from "@/lib/admin/vps-alerts";
import { PageHead, Pill } from "../ui";

function fmtBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return "Unavailable";
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${Math.round(bytes)} B`;
}

function fmtDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${s % 60}s`;
}

function pillToneForSeverity(sev: CurrentCapacitySeverity): "ok" | "warn" | "bad" | "mute" {
  if (sev === "CRITICAL") return "bad";
  if (sev === "WARNING") return "warn";
  if (sev === "UNAVAILABLE") return "mute";
  return "ok";
}

function formatEmailStatusText(summary: CapacityMonitoringSummary): string {
  switch (summary.emailStatus) {
    case "FAILED":
      return `Email status: FAILED — retry scheduled (${summary.lastFailureError || "delivery error"})`;
    case "SENT":
      return summary.lastSentAt
        ? `Email status: Sent at ${fmtDate(new Date(summary.lastSentAt), "d MMM, h:mm a")}`
        : "Email status: Sent";
    case "COOLDOWN":
      return summary.lastSentAt
        ? `Email status: Sent at ${fmtDate(new Date(summary.lastSentAt), "d MMM, h:mm a")} (cooldown active)`
        : "Email status: Cooldown active";
    case "PENDING":
      return "Email status: Pending notification (next cron evaluation)";
    default:
      return "Email status: Not triggered";
  }
}

function barColor(pct: number | null, cfg: VpsAlertConfig): string {
  if (pct === null || !Number.isFinite(pct)) return "var(--muted)";
  if (pct >= cfg.criticalPercent) return "#dc2626";
  if (pct >= cfg.warningPercent) return "#d97706";
  return "#10b981";
}

export function VpsMonitorClient({
  initialMetrics,
  initialAlertState,
  initialCapacitiesSummary,
  alertConfig,
  recipient,
  initialStateUnavailableReason,
}: {
  initialMetrics: VpsMetricsSnapshot;
  initialAlertState: VpsAlertState | null;
  initialCapacitiesSummary: Record<MonitoredCapacity, CapacityMonitoringSummary>;
  alertConfig: VpsAlertConfig;
  recipient: string;
  initialStateUnavailableReason: string | null;
}) {
  const [metrics, setMetrics] = useState<VpsMetricsSnapshot>(initialMetrics);
  const [alertState, setAlertState] = useState<VpsAlertState | null>(initialAlertState);
  const [capacitiesSummary, setCapacitiesSummary] = useState<Record<MonitoredCapacity, CapacityMonitoringSummary>>(
    initialCapacitiesSummary,
  );
  const [stateReason, setStateReason] = useState<string | null>(initialStateUnavailableReason);
  const [refreshing, setRefreshing] = useState(false);
  const [pollError, setPollError] = useState<string | null>(null);
  const [testSending, setTestSending] = useState(false);
  const [testFeedback, setTestFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.parse(initialMetrics.capturedAt));

  const fetchMetrics = useCallback(async () => {
    setRefreshing(true);
    try {
      const res = await fetch("/api/admin/vps/metrics", { cache: "no-store" });
      if (!res.ok) {
        setPollError(`Refresh failed (HTTP ${res.status})`);
        return;
      }
      const data = (await res.json()) as {
        metrics: VpsMetricsSnapshot;
        alertState: VpsAlertState | null;
        capacitiesSummary: Record<MonitoredCapacity, CapacityMonitoringSummary>;
        stateUnavailableReason: string | null;
      };
      setMetrics(data.metrics);
      setAlertState(data.alertState);
      if (data.capacitiesSummary) setCapacitiesSummary(data.capacitiesSummary);
      setStateReason(data.stateUnavailableReason);
      setPollError(null);
      setNowMs(Date.now());
    } catch {
      setPollError("Could not reach /api/admin/vps/metrics");
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    const tick = setInterval(() => {
      setNowMs(Date.now());
      if (document.visibilityState === "visible") void fetchMetrics();
    }, 30_000);
    const onVisible = () => {
      if (document.visibilityState === "visible") void fetchMetrics();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(tick);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [fetchMetrics]);

  const sendTestEmail = async () => {
    setTestSending(true);
    setTestFeedback(null);
    try {
      const res = await fetch("/api/admin/vps/test-alert", { method: "POST" });
      const data = (await res.json()) as { ok?: boolean; message?: string; error?: string };
      if (res.ok && data.ok) {
        setTestFeedback({ ok: true, text: data.message || `Test 80% alert sent to ${recipient}.` });
        await fetchMetrics();
      } else {
        setTestFeedback({ ok: false, text: data.error || `Request failed (HTTP ${res.status})` });
      }
    } catch {
      setTestFeedback({ ok: false, text: "Network error sending test alert." });
    } finally {
      setTestSending(false);
    }
  };

  const capturedMs = Date.parse(metrics.capturedAt);
  const ageSec = Number.isFinite(capturedMs) ? Math.max(0, Math.round((nowMs - capturedMs) / 1000)) : 0;
  const isStale = Boolean(pollError) || ageSec > 90;

  const diskPct = metrics.disk.available ? metrics.disk.usedPercent : null;
  const dbPct = metrics.postgres.available ? metrics.postgres.budgetPercent : null;

  return (
    <>
      <PageHead
        title="VPS & PostgreSQL Monitor"
        sub={`Host: ${metrics.hostName} · Mount: ${metrics.disk.mountPath} · Live filesystem, MemAvailable RAM, CPU load average, and PostgreSQL budget alerts.`}
        tools={
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <Pill tone={isStale ? "warn" : "ok"}>
              {isStale ? `Stale · ${ageSec}s ago` : `Last updated ${fmtDate(new Date(metrics.capturedAt), "d MMM, h:mm:ss a")}`}
            </Pill>
            <button type="button" className="btn" onClick={() => void fetchMetrics()} disabled={refreshing}>
              {refreshing ? "Refreshing…" : "Refresh now"}
            </button>
            <button type="button" className="btn primary" onClick={() => void sendTestEmail()} disabled={testSending}>
              {testSending ? "Sending…" : "Test 80% Alert Email"}
            </button>
          </div>
        }
      />

      {(pollError || stateReason || testFeedback) && (
        <div style={{ display: "grid", gap: 10, marginBottom: 16 }}>
          {pollError && (
            <div className="card" style={{ borderColor: "#d97706", padding: 12 }}>
              <strong>Live poll warning:</strong> {pollError}
            </div>
          )}
          {stateReason && (
            <div className="card" style={{ borderColor: "#dc2626", padding: 12 }}>
              <strong>Alert persistence degraded:</strong> {stateReason}
            </div>
          )}
          {testFeedback && (
            <div className="card" style={{ borderColor: testFeedback.ok ? "#10b981" : "#dc2626", padding: 12 }}>
              {testFeedback.text}
            </div>
          )}
        </div>
      )}

      <div className="kpi">
        <div className="card">
          <div className="l">
            <span>VPS Root Filesystem (/)</span>
          </div>
          <div className="v">{metrics.disk.available ? `${metrics.disk.usedPercent}%` : "Unavailable"}</div>
          <div className="d mute">
            {metrics.disk.available
              ? `${fmtBytes(metrics.disk.usedBytes)} / ${fmtBytes(metrics.disk.totalBytes)} (${fmtBytes(metrics.disk.availableBytes)} free)`
              : metrics.disk.error || "statfs(/) unavailable"}
          </div>
          {metrics.disk.available && (
            <div style={{ marginTop: 10, height: 8, borderRadius: 999, background: "var(--soft)", overflow: "hidden" }}>
              <div style={{ width: `${Math.min(100, metrics.disk.usedPercent)}%`, height: "100%", background: barColor(diskPct, alertConfig) }} />
            </div>
          )}
        </div>

        <div className="card">
          <div className="l">
            <span>PostgreSQL Storage</span>
          </div>
          <div className="v">{metrics.postgres.available ? fmtBytes(metrics.postgres.databaseSizeBytes) : "Unavailable"}</div>
          <div className="d mute">
            {dbPct !== null
              ? `${dbPct}% of ${metrics.postgres.budgetLabel}`
              : metrics.postgres.available
                ? `Quota: ${metrics.postgres.budgetLabel}`
                : metrics.postgres.error || "Database stats unavailable"}
          </div>
          {dbPct !== null && (
            <div style={{ marginTop: 10, height: 8, borderRadius: 999, background: "var(--soft)", overflow: "hidden" }}>
              <div style={{ width: `${Math.min(100, dbPct)}%`, height: "100%", background: barColor(dbPct, alertConfig) }} />
            </div>
          )}
        </div>

        <div className="card">
          <div className="l">
            <span>RAM (MemAvailable)</span>
          </div>
          <div className="v">{metrics.memory.usedPercent}%</div>
          <div className="d mute">
            {fmtBytes(metrics.memory.usedBytes)} used · {fmtBytes(metrics.memory.availableBytes)} available / {fmtBytes(metrics.memory.totalBytes)}
          </div>
        </div>

        <div className="card">
          <div className="l">
            <span>{metrics.cpu.label}</span>
          </div>
          <div className="v">{metrics.cpu.loadAvg1m.toFixed(2)}</div>
          <div className="d mute">
            1m / 5m / 15m: {metrics.cpu.loadAvg1m} · {metrics.cpu.loadAvg5m} · {metrics.cpu.loadAvg15m} ({metrics.cpu.cpuCount} cores)
          </div>
        </div>

        <div className="card">
          <div className="l">
            <span>{metrics.uptime.label}</span>
          </div>
          <div className="v">{fmtDuration(metrics.uptime.applicationSeconds)}</div>
          <div className="d mute">
            Host: {fmtDuration(metrics.uptime.hostSeconds)} · {metrics.uptime.nodeVersion} (PID {metrics.uptime.pid})
          </div>
        </div>
      </div>

      <div style={{ display: "grid", gap: 16, gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))", marginTop: 16 }}>
        <section className="card" style={{ padding: 18 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
            <h2 style={{ margin: 0, fontSize: 17 }}>Storage Threshold & Email Alerting</h2>
            <Pill
              tone={
                capacitiesSummary.VPS_DISK.currentSeverity === "CRITICAL" ||
                capacitiesSummary.POSTGRES_DATABASE.currentSeverity === "CRITICAL"
                  ? "bad"
                  : capacitiesSummary.VPS_DISK.currentSeverity === "WARNING" ||
                      capacitiesSummary.POSTGRES_DATABASE.currentSeverity === "WARNING"
                    ? "warn"
                    : "ok"
              }
            >
              Warning {alertConfig.warningPercent}% · Critical {alertConfig.criticalPercent}%
            </Pill>
          </div>
          <dl style={{ display: "grid", gridTemplateColumns: "auto 1fr", gap: "8px 16px", margin: 0, fontSize: 14 }}>
            <dt className="mute">Alert Recipient</dt>
            <dd style={{ margin: 0, fontWeight: 600 }}>{recipient}</dd>
            <dt className="mute">Thresholds</dt>
            <dd style={{ margin: 0 }}>
              Warning {alertConfig.warningPercent}% · Critical {alertConfig.criticalPercent}% · Reset &lt; {alertConfig.resetPercent}% · Cooldown {alertConfig.cooldownHours}h · Failure retry {alertConfig.failureRetryMinutes}m
            </dd>
            <dt className="mute">VPS Disk Severity</dt>
            <dd style={{ margin: 0 }}>
              <Pill tone={pillToneForSeverity(capacitiesSummary.VPS_DISK.currentSeverity)}>
                {capacitiesSummary.VPS_DISK.currentSeverity}
                {capacitiesSummary.VPS_DISK.percent !== null ? ` — ${capacitiesSummary.VPS_DISK.percent}%` : ""}
              </Pill>{" "}
              <span className="mute">{formatEmailStatusText(capacitiesSummary.VPS_DISK)}</span>
            </dd>
            <dt className="mute">Postgres DB Severity</dt>
            <dd style={{ margin: 0 }}>
              <Pill tone={pillToneForSeverity(capacitiesSummary.POSTGRES_DATABASE.currentSeverity)}>
                {capacitiesSummary.POSTGRES_DATABASE.currentSeverity}
                {capacitiesSummary.POSTGRES_DATABASE.percent !== null ? ` — ${capacitiesSummary.POSTGRES_DATABASE.percent}%` : ""}
              </Pill>{" "}
              <span className="mute">{formatEmailStatusText(capacitiesSummary.POSTGRES_DATABASE)}</span>
            </dd>
            <dt className="mute">Manual Test Cooldown</dt>
            <dd style={{ margin: 0 }}>
              {alertState?.manualTestSentAt
                ? `Last test sent ${fmtDate(new Date(alertState.manualTestSentAt), "d MMM, h:mm:ss a")} (${alertConfig.manualTestCooldownMinutes}m cooldown)`
                : `Ready (${alertConfig.manualTestCooldownMinutes}m cooldown)`}
            </dd>
          </dl>
        </section>

        <section className="card" style={{ padding: 18 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
            <h2 style={{ margin: 0, fontSize: 17 }}>PostgreSQL Health & Connections</h2>
            <Pill tone={metrics.postgres.available ? "ok" : "bad"}>
              {metrics.postgres.available ? (metrics.postgres.databaseName ?? "Connected") : "Unavailable"}
            </Pill>
          </div>
          {metrics.postgres.connections ? (
            <dl style={{ display: "grid", gridTemplateColumns: "auto 1fr", gap: "8px 16px", margin: 0, fontSize: 14 }}>
              <dt className="mute">Total Connections</dt>
              <dd style={{ margin: 0, fontWeight: 600 }}>
                {metrics.postgres.connections.total}
                {metrics.postgres.connections.maxConnections ? ` / ${metrics.postgres.connections.maxConnections} max` : ""}
              </dd>
              <dt className="mute">Active Queries</dt>
              <dd style={{ margin: 0 }}>{metrics.postgres.connections.active}</dd>
              <dt className="mute">Idle Connections</dt>
              <dd style={{ margin: 0 }}>{metrics.postgres.connections.idle}</dd>
            </dl>
          ) : (
            <p className="mute" style={{ margin: 0 }}>
              {metrics.postgres.error || "Connection breakdown unavailable."}
            </p>
          )}
        </section>
      </div>

      <section className="card" style={{ padding: 18, marginTop: 16 }}>
        <h2 style={{ margin: "0 0 12px", fontSize: 17 }}>Top 10 PostgreSQL Tables by Total Size</h2>
        {metrics.postgres.topTables.length > 0 ? (
          <div style={{ overflowX: "auto", maxWidth: "100%" }}>
            <table className="tbl">
              <thead>
                <tr>
                  <th>Table</th>
                  <th style={{ textAlign: "right" }}>Total Size</th>
                  <th style={{ textAlign: "right" }}>Table Heap</th>
                  <th style={{ textAlign: "right" }}>Indexes</th>
                </tr>
              </thead>
              <tbody>
                {metrics.postgres.topTables.map((t) => (
                  <tr key={t.tableName}>
                    <td style={{ fontFamily: "monospace", fontSize: 13 }}>{t.tableName}</td>
                    <td style={{ textAlign: "right", fontWeight: 600 }}>{fmtBytes(t.totalBytes)}</td>
                    <td style={{ textAlign: "right" }}>{fmtBytes(t.tableBytes)}</td>
                    <td style={{ textAlign: "right" }}>{fmtBytes(t.indexBytes)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="mute" style={{ margin: 0 }}>
            {metrics.postgres.available ? "No user tables found." : "Table breakdown unavailable while database metrics are unreachable."}
          </p>
        )}
      </section>
    </>
  );
}
