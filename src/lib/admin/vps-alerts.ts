import "server-only";
import { open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sendEmail, THABAAL_INBOX } from "@/lib/email";
import { collectVpsMetrics, type VpsMetricsSnapshot } from "./vps-metrics";

export type MonitoredCapacity = "VPS_DISK" | "POSTGRES_DATABASE";
export type CapacitySeverity = "OK" | "WARNING" | "CRITICAL";

export type CapacityAlertState = {
  activeSeverity: CapacitySeverity;
  lastWarningSentAt: string | null;
  lastCriticalSentAt: string | null;
  lastFailureAt: string | null;
  lastFailureError: string | null;
  lastKnownPercent: number | null;
};

export type VpsAlertState = {
  version: 1;
  manualTestSentAt: string | null;
  capacities: Record<MonitoredCapacity, CapacityAlertState>;
};

export type VpsAlertConfig = {
  warningPercent: number;
  criticalPercent: number;
  resetPercent: number;
  cooldownHours: number;
  failureRetryMinutes: number;
  manualTestCooldownMinutes: number;
};

export type VpsAlertEvaluationResult = {
  ok: boolean;
  skippedReason?: string;
  sent: boolean;
  capacitiesDue: Array<{ capacity: MonitoredCapacity; severity: "WARNING" | "CRITICAL"; percent: number }>;
  error?: string;
  state: VpsAlertState | null;
};

export type TestVpsAlertResult =
  | { ok: true; status: 200; sentAt: string; recipient: string; message: string }
  | { ok: false; status: 429 | 500 | 503; retryAfterSeconds?: number; error: string };

const DEFAULT_LOCK_STALE_MS = 120_000;

function parseEnvNumber(raw: string | undefined, fallback: number, min = 0): number {
  if (!raw) return fallback;
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || n < min) return fallback;
  return n;
}

export function getVpsAlertConfig(env: NodeJS.ProcessEnv = process.env): VpsAlertConfig {
  return {
    warningPercent: parseEnvNumber(env.VPS_STORAGE_WARNING_PERCENT, 80, 1),
    criticalPercent: parseEnvNumber(env.VPS_STORAGE_CRITICAL_PERCENT, 90, 1),
    resetPercent: parseEnvNumber(env.VPS_STORAGE_RESET_PERCENT, 75, 0),
    cooldownHours: parseEnvNumber(env.VPS_STORAGE_COOLDOWN_HOURS, 24, 0),
    failureRetryMinutes: parseEnvNumber(env.VPS_STORAGE_FAILURE_RETRY_MINUTES, 15, 0),
    manualTestCooldownMinutes: parseEnvNumber(env.VPS_ALERT_TEST_COOLDOWN_MINUTES, 5, 0),
  };
}

export function createInitialCapacityState(): CapacityAlertState {
  return {
    activeSeverity: "OK",
    lastWarningSentAt: null,
    lastCriticalSentAt: null,
    lastFailureAt: null,
    lastFailureError: null,
    lastKnownPercent: null,
  };
}

export function createInitialVpsAlertState(): VpsAlertState {
  return {
    version: 1,
    manualTestSentAt: null,
    capacities: {
      VPS_DISK: createInitialCapacityState(),
      POSTGRES_DATABASE: createInitialCapacityState(),
    },
  };
}

/**
 * Resolves alert state storage OUTSIDE any deploy release directory.
 * Fails closed in production if `THABAAL_SHARED_DIR` is missing.
 */
export function resolveAlertStatePaths(
  opts: { sharedDir?: string; nodeEnv?: string } = {},
  env: NodeJS.ProcessEnv = process.env,
): { stateFile: string; lockFile: string } {
  const nodeEnv = opts.nodeEnv ?? env.NODE_ENV ?? "development";
  const configured = (opts.sharedDir ?? env.THABAAL_SHARED_DIR)?.trim();
  if (nodeEnv === "production" && !configured) {
    throw new Error("THABAAL_SHARED_DIR must be configured in production for VPS alert persistence");
  }
  const dir = configured || os.tmpdir();
  return {
    stateFile: path.join(dir, "vps-storage-alert-state.json"),
    lockFile: path.join(dir, "vps-storage-alert-state.lock"),
  };
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as { code?: string })?.code;
    return code === "EPERM";
  }
}

async function isLockStale(lockFile: string, staleMs: number, nowMs: number): Promise<boolean> {
  try {
    const raw = await readFile(lockFile, "utf8");
    const parsed = JSON.parse(raw) as { pid?: unknown; startedAt?: unknown };
    const startedAt = typeof parsed.startedAt === "number" ? parsed.startedAt : null;
    const pid = typeof parsed.pid === "number" ? parsed.pid : null;
    if (startedAt !== null && nowMs - startedAt > staleMs) return true;
    if (pid !== null && !isPidAlive(pid)) return true;
    return false;
  } catch {
    try {
      const info = await stat(lockFile);
      return nowMs - info.mtimeMs > staleMs;
    } catch {
      return false;
    }
  }
}

/**
 * Exclusive filesystem lock (`wx` create flag) with stale-lock recovery (age or dead PID).
 * Returns `null` cleanly if another active worker already holds the lock.
 */
export async function withVpsAlertLock<T>(
  lockFile: string,
  fn: () => Promise<T>,
  opts: { staleMs?: number; nowMs?: number } = {},
): Promise<T | null> {
  const staleMs = opts.staleMs ?? DEFAULT_LOCK_STALE_MS;
  const nowMs = opts.nowMs ?? Date.now();

  const tryAcquire = async () => {
    const handle = await open(lockFile, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: nowMs }), "utf8");
    } finally {
      await handle.close();
    }
  };

  try {
    await tryAcquire();
  } catch (err) {
    if ((err as { code?: string })?.code !== "EEXIST") throw err;
    const stale = await isLockStale(lockFile, staleMs, nowMs);
    if (!stale) return null;
    await unlink(lockFile).catch(() => {});
    try {
      await tryAcquire();
    } catch (retryErr) {
      if ((retryErr as { code?: string })?.code === "EEXIST") return null;
      throw retryErr;
    }
  }

  try {
    return await fn();
  } finally {
    await unlink(lockFile).catch(() => {});
  }
}

function normalizeAlertState(raw: unknown): VpsAlertState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid VPS alert state object");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1 || !obj.capacities || typeof obj.capacities !== "object") {
    throw new Error("Unsupported VPS alert state schema");
  }
  const caps = obj.capacities as Record<string, unknown>;
  const readCap = (key: MonitoredCapacity): CapacityAlertState => {
    const c = (caps[key] ?? {}) as Record<string, unknown>;
    const sev = c.activeSeverity;
    const activeSeverity: CapacitySeverity =
      sev === "WARNING" || sev === "CRITICAL" || sev === "OK" ? sev : "OK";
    return {
      activeSeverity,
      lastWarningSentAt: typeof c.lastWarningSentAt === "string" ? c.lastWarningSentAt : null,
      lastCriticalSentAt: typeof c.lastCriticalSentAt === "string" ? c.lastCriticalSentAt : null,
      lastFailureAt: typeof c.lastFailureAt === "string" ? c.lastFailureAt : null,
      lastFailureError: typeof c.lastFailureError === "string" ? c.lastFailureError : null,
      lastKnownPercent: typeof c.lastKnownPercent === "number" ? c.lastKnownPercent : null,
    };
  };
  return {
    version: 1,
    manualTestSentAt: typeof obj.manualTestSentAt === "string" ? obj.manualTestSentAt : null,
    capacities: {
      VPS_DISK: readCap("VPS_DISK"),
      POSTGRES_DATABASE: readCap("POSTGRES_DATABASE"),
    },
  };
}

export async function readAlertState(stateFile: string): Promise<VpsAlertState> {
  try {
    const raw = await readFile(stateFile, "utf8");
    return normalizeAlertState(JSON.parse(raw));
  } catch (err) {
    if ((err as { code?: string })?.code === "ENOENT") {
      return createInitialVpsAlertState();
    }
    throw new Error(
      `Failed reading VPS alert state file cleanly: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export async function writeAlertStateAtomic(stateFile: string, state: VpsAlertState): Promise<void> {
  const tmpFile = `${stateFile}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}`;
  await writeFile(tmpFile, JSON.stringify(state, null, 2), { encoding: "utf8", mode: 0o600 });
  await rename(tmpFile, stateFile);
}

function msSince(iso: string | null, nowMs: number): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  return nowMs - parsed;
}

export function evaluateCapacityTransition(opts: {
  capacity: MonitoredCapacity;
  prev: CapacityAlertState;
  available: boolean;
  percent: number | null;
  config: VpsAlertConfig;
  now: Date;
}): {
  next: CapacityAlertState;
  dueSeverity: "WARNING" | "CRITICAL" | null;
} {
  const { prev, available, percent, config, now } = opts;
  const nowMs = now.getTime();

  // Retain existing threshold & cooldown history if DB/disk read is temporarily unavailable.
  if (!available || percent === null || !Number.isFinite(percent)) {
    return { next: { ...prev }, dueSeverity: null };
  }

  // Hysteresis reset strictly below resetPercent (default 75%).
  if (percent < config.resetPercent) {
    return {
      next: {
        activeSeverity: "OK",
        lastWarningSentAt: null,
        lastCriticalSentAt: null,
        lastFailureAt: null,
        lastFailureError: null,
        lastKnownPercent: percent,
      },
      dueSeverity: null,
    };
  }

  const next: CapacityAlertState = { ...prev, lastKnownPercent: percent };
  const cooldownMs = config.cooldownHours * 3_600_000;
  const retryMs = config.failureRetryMinutes * 60_000;
  const sinceFailure = msSince(prev.lastFailureAt, nowMs);
  const retryBlocked = sinceFailure !== null && sinceFailure < retryMs;

  if (percent >= config.criticalPercent) {
    const sinceCrit = msSince(prev.lastCriticalSentAt, nowMs);
    const criticalDue =
      prev.activeSeverity !== "CRITICAL" ||
      prev.lastCriticalSentAt === null ||
      (sinceCrit !== null && sinceCrit >= cooldownMs);
    if (criticalDue && !retryBlocked) {
      return { next, dueSeverity: "CRITICAL" };
    }
    return { next, dueSeverity: null };
  }

  if (percent >= config.warningPercent) {
    // Wait until hysteresis reset or cooldown if already in WARNING/CRITICAL above 80%.
    if (prev.activeSeverity === "OK") {
      if (!retryBlocked) return { next, dueSeverity: "WARNING" };
      return { next, dueSeverity: null };
    }
    const lastSentIso =
      prev.activeSeverity === "CRITICAL" ? (prev.lastCriticalSentAt ?? prev.lastWarningSentAt) : prev.lastWarningSentAt;
    const sinceLast = msSince(lastSentIso, nowMs);
    if ((sinceLast === null || sinceLast >= cooldownMs) && !retryBlocked) {
      return { next, dueSeverity: "WARNING" };
    }
    return { next, dueSeverity: null };
  }

  // Inside [resetPercent, warningPercent) e.g. [75, 80): keep prior activeSeverity (hysteresis).
  return { next, dueSeverity: null };
}

function fmtGiB(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return "Unavailable";
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
}

export function buildStorageAlertEmailPayload(opts: {
  due: Array<{ capacity: MonitoredCapacity; severity: "WARNING" | "CRITICAL"; percent: number }>;
  metrics: VpsMetricsSnapshot;
  isTest?: boolean;
}) {
  const highest = opts.due.some((d) => d.severity === "CRITICAL") ? "CRITICAL" : "WARNING";
  const capNames = opts.due.map((d) =>
    d.capacity === "VPS_DISK" ? `VPS Disk (${d.percent}%)` : `Postgres DB (${d.percent}%)`,
  );
  const subjectPrefix = opts.isTest ? `[TEST ALERT]` : `[${highest}]`;
  const subject = `${subjectPrefix} Thabaal Storage Alert: ${capNames.join(" & ")}`;

  const topTablesSummary =
    opts.metrics.postgres.available && opts.metrics.postgres.topTables.length > 0
      ? opts.metrics.postgres.topTables
          .slice(0, 5)
          .map((t) => `${t.tableName}: ${fmtGiB(t.totalBytes)}`)
          .join("\n")
      : "Unavailable";

  const rows: [string, string][] = [
    ["Recipient", THABAAL_INBOX],
    [
      "VPS Root Disk (/)",
      opts.metrics.disk.available
        ? `${opts.metrics.disk.usedPercent}% (${fmtGiB(opts.metrics.disk.usedBytes)} / ${fmtGiB(opts.metrics.disk.totalBytes)})`
        : `Unavailable (${opts.metrics.disk.error ?? "unknown"})`,
    ],
    [
      "PostgreSQL Database",
      opts.metrics.postgres.available
        ? `${opts.metrics.postgres.budgetPercent !== null ? `${opts.metrics.postgres.budgetPercent}% of budget` : "Unconfigured budget"} (${fmtGiB(opts.metrics.postgres.databaseSizeBytes)} used · ${opts.metrics.postgres.budgetLabel})`
        : `Unavailable (${opts.metrics.postgres.error ?? "unknown"})`,
    ],
    [
      "RAM (MemAvailable)",
      `${opts.metrics.memory.usedPercent}% used (${fmtGiB(opts.metrics.memory.usedBytes)} / ${fmtGiB(opts.metrics.memory.totalBytes)})`,
    ],
    [
      "CPU load average",
      `${opts.metrics.cpu.loadAvg1m} / ${opts.metrics.cpu.loadAvg5m} / ${opts.metrics.cpu.loadAvg15m} (${opts.metrics.cpu.cpuCount} vCPU)`,
    ],
    ["Top PostgreSQL Tables", topTablesSummary],
    ["Captured at (UTC)", opts.metrics.capturedAt],
  ];

  const intro = opts.isTest
    ? "This is an operator-triggered manual test of the Thabaal VPS & PostgreSQL 80% storage alert pipeline. Live alert state was NOT modified."
    : `Thabaal infrastructure storage crossed a monitored threshold (${highest}). Please inspect usage cleanly on the Admin VPS & DB monitor.`;

  return {
    to: THABAAL_INBOX,
    subject,
    intro,
    rows,
    button: {
      label: "Open Admin VPS & DB Monitor",
      url: "https://www.thabaal.in/admin/vps",
    },
  };
}

export async function evaluateVpsUsageAlerts(opts: {
  metrics?: VpsMetricsSnapshot;
  now?: Date;
  sharedDir?: string;
  nodeEnv?: string;
  sendEmailFn?: typeof sendEmail;
  config?: VpsAlertConfig;
} = {}): Promise<VpsAlertEvaluationResult> {
  const now = opts.now ?? new Date();
  const config = opts.config ?? getVpsAlertConfig();
  const emailFn = opts.sendEmailFn ?? sendEmail;
  const { stateFile, lockFile } = resolveAlertStatePaths({ sharedDir: opts.sharedDir, nodeEnv: opts.nodeEnv });

  const locked = await withVpsAlertLock(lockFile, async () => {
    const state = await readAlertState(stateFile);
    const metrics = opts.metrics ?? (await collectVpsMetrics());

    const diskEval = evaluateCapacityTransition({
      capacity: "VPS_DISK",
      prev: state.capacities.VPS_DISK,
      available: metrics.disk.available,
      percent: metrics.disk.available ? metrics.disk.usedPercent : null,
      config,
      now,
    });

    const dbEval = evaluateCapacityTransition({
      capacity: "POSTGRES_DATABASE",
      prev: state.capacities.POSTGRES_DATABASE,
      available: metrics.postgres.available && metrics.postgres.budgetPercent !== null,
      percent: metrics.postgres.budgetPercent,
      config,
      now,
    });

    const nextState: VpsAlertState = {
      ...state,
      capacities: {
        VPS_DISK: diskEval.next,
        POSTGRES_DATABASE: dbEval.next,
      },
    };

    const due: Array<{ capacity: MonitoredCapacity; severity: "WARNING" | "CRITICAL"; percent: number }> = [];
    if (diskEval.dueSeverity && metrics.disk.available) {
      due.push({ capacity: "VPS_DISK", severity: diskEval.dueSeverity, percent: metrics.disk.usedPercent });
    }
    if (dbEval.dueSeverity && metrics.postgres.budgetPercent !== null) {
      due.push({ capacity: "POSTGRES_DATABASE", severity: dbEval.dueSeverity, percent: metrics.postgres.budgetPercent });
    }

    if (due.length === 0) {
      await writeAlertStateAtomic(stateFile, nextState);
      return { ok: true, sent: false, capacitiesDue: [], state: nextState } satisfies VpsAlertEvaluationResult;
    }

    const emailPayload = buildStorageAlertEmailPayload({ due, metrics });
    const emailRes = await emailFn(emailPayload);
    const nowIso = now.toISOString();

    if (emailRes.ok) {
      for (const d of due) {
        const cur = nextState.capacities[d.capacity];
        cur.activeSeverity = d.severity;
        cur.lastFailureAt = null;
        cur.lastFailureError = null;
        if (d.severity === "CRITICAL") cur.lastCriticalSentAt = nowIso;
        else cur.lastWarningSentAt = nowIso;
      }
      await writeAlertStateAtomic(stateFile, nextState);
      return { ok: true, sent: true, capacitiesDue: due, state: nextState } satisfies VpsAlertEvaluationResult;
    }

    for (const d of due) {
      const cur = nextState.capacities[d.capacity];
      cur.lastFailureAt = nowIso;
      cur.lastFailureError = emailRes.error ?? "Email send failed";
    }
    await writeAlertStateAtomic(stateFile, nextState);
    return {
      ok: false,
      sent: false,
      capacitiesDue: due,
      error: emailRes.error ?? "Email send failed",
      state: nextState,
    } satisfies VpsAlertEvaluationResult;
  });

  if (locked === null) {
    return {
      ok: true,
      skippedReason: "LOCKED_BY_ACTIVE_WORKER",
      sent: false,
      capacitiesDue: [],
      state: null,
    };
  }
  return locked;
}

export async function sendTestVpsAlertEmail(opts: {
  metrics?: VpsMetricsSnapshot;
  now?: Date;
  sharedDir?: string;
  nodeEnv?: string;
  sendEmailFn?: typeof sendEmail;
  config?: VpsAlertConfig;
} = {}): Promise<TestVpsAlertResult> {
  const now = opts.now ?? new Date();
  const config = opts.config ?? getVpsAlertConfig();
  const emailFn = opts.sendEmailFn ?? sendEmail;
  const { stateFile, lockFile } = resolveAlertStatePaths({ sharedDir: opts.sharedDir, nodeEnv: opts.nodeEnv });

  const locked = await withVpsAlertLock(lockFile, async (): Promise<TestVpsAlertResult> => {
    const state = await readAlertState(stateFile);
    const nowMs = now.getTime();
    const cooldownMs = config.manualTestCooldownMinutes * 60_000;
    const elapsed = msSince(state.manualTestSentAt, nowMs);
    if (elapsed !== null && elapsed < cooldownMs) {
      const retryAfterSeconds = Math.max(1, Math.ceil((cooldownMs - elapsed) / 1000));
      return {
        ok: false,
        status: 429,
        retryAfterSeconds,
        error: `Please wait ${retryAfterSeconds}s before sending another test alert email.`,
      };
    }

    const metrics = opts.metrics ?? (await collectVpsMetrics());
    const emailPayload = buildStorageAlertEmailPayload({
      due: [{ capacity: "VPS_DISK", severity: "WARNING", percent: config.warningPercent }],
      metrics,
      isTest: true,
    });
    const emailRes = await emailFn(emailPayload);
    if (!emailRes.ok) {
      return {
        ok: false,
        status: 500,
        error: emailRes.error ?? "Could not send test alert email",
      };
    }

    const nowIso = now.toISOString();
    const nextState: VpsAlertState = {
      ...state,
      manualTestSentAt: nowIso,
    };
    await writeAlertStateAtomic(stateFile, nextState);
    return {
      ok: true,
      status: 200,
      sentAt: nowIso,
      recipient: THABAAL_INBOX,
      message: `Test 80% storage alert sent to ${THABAAL_INBOX}.`,
    };
  });

  if (locked === null) {
    return {
      ok: false,
      status: 503,
      error: "Alert dispatcher lock busy; try again in a moment.",
    };
  }
  return locked;
}

export type CurrentCapacitySeverity = "OK" | "WARNING" | "CRITICAL" | "UNAVAILABLE";
export type AlertEmailDeliveryStatus = "NOT_SENT" | "SENT" | "COOLDOWN" | "PENDING" | "FAILED";

export type CapacityMonitoringSummary = {
  capacity: MonitoredCapacity;
  currentSeverity: CurrentCapacitySeverity;
  percent: number | null;
  emailStatus: AlertEmailDeliveryStatus;
  lastSentAt: string | null;
  lastFailureError: string | null;
};

export function deriveCurrentCapacitySeverity(opts: {
  available: boolean;
  percent: number | null;
  config: VpsAlertConfig;
}): CurrentCapacitySeverity {
  if (!opts.available || opts.percent === null || !Number.isFinite(opts.percent)) return "UNAVAILABLE";
  if (opts.percent >= opts.config.criticalPercent) return "CRITICAL";
  if (opts.percent >= opts.config.warningPercent) return "WARNING";
  return "OK";
}

export function deriveCapacitySummary(opts: {
  capacity: MonitoredCapacity;
  available: boolean;
  percent: number | null;
  episode: CapacityAlertState | null;
  config: VpsAlertConfig;
  now?: Date;
}): CapacityMonitoringSummary {
  const nowMs = (opts.now ?? new Date()).getTime();
  const currentSeverity = deriveCurrentCapacitySeverity(opts);
  const ep = opts.episode;
  const lastSentAt = ep?.lastCriticalSentAt ?? ep?.lastWarningSentAt ?? null;
  const lastFailMs = msSince(ep?.lastFailureAt ?? null, nowMs);
  const lastSentMs = msSince(lastSentAt, nowMs);
  const hasRecentUnresolvedFailure =
    Boolean(ep?.lastFailureAt) && (lastSentAt === null || (lastFailMs !== null && lastSentMs !== null && lastFailMs <= lastSentMs));

  let emailStatus: AlertEmailDeliveryStatus = "NOT_SENT";
  if (hasRecentUnresolvedFailure) {
    emailStatus = "FAILED";
  } else if (currentSeverity === "CRITICAL") {
    if (ep?.lastCriticalSentAt) {
      const critAge = msSince(ep.lastCriticalSentAt, nowMs);
      emailStatus = critAge !== null && critAge < opts.config.cooldownHours * 3_600_000 ? "COOLDOWN" : "SENT";
    } else {
      emailStatus = "PENDING";
    }
  } else if (currentSeverity === "WARNING") {
    const sentIso = ep?.lastWarningSentAt ?? ep?.lastCriticalSentAt ?? null;
    if (sentIso) {
      const warnAge = msSince(sentIso, nowMs);
      emailStatus = warnAge !== null && warnAge < opts.config.cooldownHours * 3_600_000 ? "COOLDOWN" : "SENT";
    } else {
      emailStatus = "PENDING";
    }
  }

  return {
    capacity: opts.capacity,
    currentSeverity,
    percent: opts.available ? opts.percent : null,
    emailStatus,
    lastSentAt,
    lastFailureError: hasRecentUnresolvedFailure ? (ep?.lastFailureError ?? "Delivery failed") : null,
  };
}

export function summarizeMonitoredCapacities(
  metrics: VpsMetricsSnapshot,
  state: VpsAlertState | null,
  config: VpsAlertConfig,
  now = new Date(),
): Record<MonitoredCapacity, CapacityMonitoringSummary> {
  return {
    VPS_DISK: deriveCapacitySummary({
      capacity: "VPS_DISK",
      available: metrics.disk.available,
      percent: metrics.disk.available ? metrics.disk.usedPercent : null,
      episode: state?.capacities.VPS_DISK ?? null,
      config,
      now,
    }),
    POSTGRES_DATABASE: deriveCapacitySummary({
      capacity: "POSTGRES_DATABASE",
      available: metrics.postgres.available && metrics.postgres.budgetPercent !== null,
      percent: metrics.postgres.budgetPercent,
      episode: state?.capacities.POSTGRES_DATABASE ?? null,
      config,
      now,
    }),
  };
}

export async function getVpsAlertOverview(
  opts: { sharedDir?: string; nodeEnv?: string; metrics?: VpsMetricsSnapshot } = {},
) {
  const config = getVpsAlertConfig();
  let state: VpsAlertState | null = null;
  let stateUnavailableReason: string | null = null;
  try {
    const { stateFile } = resolveAlertStatePaths({ sharedDir: opts.sharedDir, nodeEnv: opts.nodeEnv });
    state = await readAlertState(stateFile);
  } catch (error) {
    stateUnavailableReason = error instanceof Error ? error.message : "Alert state unavailable";
  }

  const capacitiesSummary = opts.metrics ? summarizeMonitoredCapacities(opts.metrics, state, config) : null;
  return {
    recipient: THABAAL_INBOX,
    config,
    state,
    capacitiesSummary,
    stateUnavailableReason,
  };
}
