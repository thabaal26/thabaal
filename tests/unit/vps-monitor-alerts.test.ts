import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import type { VpsMetricsSnapshot } from "../../src/lib/admin/vps-metrics";
import {
  clearTopTablesCacheForTest,
  collectVpsMetrics,
  parseDbStorageLimitMb,
  parseProcMeminfo,
  readCpuMetrics,
  readDiskMetrics,
  readPostgresMetrics,
  readUptimeMetrics,
} from "../../src/lib/admin/vps-metrics";
import {
  createInitialVpsAlertState,
  deriveCurrentCapacitySeverity,
  evaluateVpsUsageAlerts,
  getVpsAlertConfig,
  resolveAlertStatePaths,
  sendTestVpsAlertEmail,
  summarizeMonitoredCapacities,
  withVpsAlertLock,
} from "../../src/lib/admin/vps-alerts";

function fakeMetrics(overrides: { diskPct?: number; diskOk?: boolean; dbPct?: number | null; dbOk?: boolean } = {}): VpsMetricsSnapshot {
  const diskOk = overrides.diskOk ?? true;
  const diskPct = overrides.diskPct ?? 31;
  const dbOk = overrides.dbOk ?? true;
  const dbPct = overrides.dbPct === undefined ? 10 : overrides.dbPct;

  return {
    hostName: "qa-host",
    sampledAt: "2026-12-07T05:00:00.000Z",
    capturedAt: "2026-12-07T05:00:00.000Z",
    disk: {
      available: diskOk,
      mountPath: "/",
      totalBytes: 48 * 1024 ** 3,
      usedBytes: Math.round((48 * 1024 ** 3 * diskPct) / 100),
      freeBytes: Math.round((48 * 1024 ** 3 * (100 - diskPct)) / 100),
      availableBytes: Math.round((48 * 1024 ** 3 * (100 - diskPct)) / 100),
      usedPercent: diskPct,
      ...(diskOk ? {} : { error: "statfs error" }),
    },
    memory: {
      source: "proc_meminfo",
      totalBytes: 8 * 1024 ** 3,
      availableBytes: 5 * 1024 ** 3,
      usedBytes: 3 * 1024 ** 3,
      usedPercent: 37.5,
    },
    cpu: readCpuMetrics(),
    uptime: readUptimeMetrics(),
    postgres: {
      available: dbOk,
      databaseName: "thabaal",
      databaseSizeBytes: dbPct !== null ? Math.round((16 * 1024 ** 3 * dbPct) / 100) : null,
      configuredLimitBytes: dbPct !== null ? 16 * 1024 ** 3 : null,
      configuredLimitMb: dbPct !== null ? 16384 : null,
      budgetPercent: dbPct,
      budgetLabel: dbPct !== null ? "Monitoring budget (16 GiB)" : "Unconfigured / Unavailable",
      connections: dbOk ? { total: 4, active: 1, idle: 3, maxConnections: 100 } : null,
      topTables: [{ tableName: "public.Message", totalBytes: 12 * 1024 ** 2, tableBytes: 8 * 1024 ** 2, indexBytes: 4 * 1024 ** 2 }],
      ...(dbOk ? {} : { error: "PG connection timeout" }),
    },
  };
}

describe("Part B: Admin VPS & Postgres metrics collectors", () => {
  test("statfs disk uses allocated blocks (total - free), not available blocks, and degrades safely on failure", async () => {
    const okDisk = await readDiskMetrics("/", async () => ({
      type: 0,
      bsize: 4096,
      blocks: 1000,
      bfree: 400,
      bavail: 350, // reserved blocks differ from free!
      files: 100,
      ffree: 50,
    }));
    assert.equal(okDisk.available, true);
    assert.equal(okDisk.usedBytes, 600 * 4096);
    assert.equal(okDisk.usedPercent, 60);

    const errDisk = await readDiskMetrics("/", async () => {
      throw new Error("EACCES");
    });
    assert.equal(errDisk.available, false);
    assert.match(errDisk.error ?? "", /EACCES/);
  });

  test("/proc/meminfo parses MemAvailable cleanly (page cache never counted as used RAM)", () => {
    const sample = [
      "MemTotal:        8000000 kB",
      "MemFree:          400000 kB",
      "MemAvailable:    6000000 kB",
      "Buffers:          500000 kB",
      "Cached:          5000000 kB",
    ].join("\n");
    const parsed = parseProcMeminfo(sample);
    assert.ok(parsed !== null);
    assert.equal(parsed.totalBytes, 8_000_000 * 1024);
    assert.equal(parsed.availableBytes, 6_000_000 * 1024);
    assert.equal(parsed.usedPercent, 25);
  });

  test("DB_STORAGE_LIMIT_MB unset or invalid resolves to null (Unconfigured / Unavailable), never 0%", () => {
    assert.equal(parseDbStorageLimitMb(undefined), null);
    assert.equal(parseDbStorageLimitMb(""), null);
    assert.equal(parseDbStorageLimitMb("0"), null);
    assert.equal(parseDbStorageLimitMb("-100"), null);
    assert.equal(parseDbStorageLimitMb("abc"), null);
    assert.equal(parseDbStorageLimitMb("16384"), 16384);
  });

  test("readPostgresMetrics converts BigInt sizes to numbers and never exposes raw query text", async () => {
    const pg = await readPostgresMetrics(null);
    assert.equal(pg.available, true);
    assert.equal(typeof pg.databaseSizeBytes, "number");
    assert.equal(pg.budgetPercent, null);
    assert.equal(pg.budgetLabel, "Unconfigured / Unavailable");
    assert.equal("query" in (pg.connections ?? {}), false);

    const pgBudget = await readPostgresMetrics(16384);
    assert.equal(typeof pgBudget.budgetPercent, "number");
  });

  test("top-10 tables catalog cache reuses snapshot within 5 minutes and refreshes on bypassTableCache", async () => {
    clearTopTablesCacheForTest();
    const first = await readPostgresMetrics(16384, { nowMs: 1_000_000 });
    const cached = await readPostgresMetrics(16384, { nowMs: 1_030_000 });
    const refreshed = await readPostgresMetrics(16384, { bypassTableCache: true, nowMs: 1_060_000 });
    assert.equal(first.topTablesCachedAt, cached.topTablesCachedAt);
    assert.notEqual(first.topTablesCachedAt, refreshed.topTablesCachedAt);
  });

  test("collectVpsMetrics attaches transparent hostName and sampledAt", async () => {
    const snap = await collectVpsMetrics();
    assert.ok(snap.hostName.length > 0);
    assert.ok(Date.parse(snap.sampledAt) > 0);
  });

  test("currentSeverity derives from live usage independently of email alert state (93.3% never displays OK)", () => {
    const cfg = getVpsAlertConfig({ NODE_ENV: "test" });
    assert.equal(deriveCurrentCapacitySeverity({ available: true, percent: 93.3, config: cfg }), "CRITICAL");
    assert.equal(deriveCurrentCapacitySeverity({ available: true, percent: 84.1, config: cfg }), "WARNING");
    assert.equal(deriveCurrentCapacitySeverity({ available: true, percent: 31.4, config: cfg }), "OK");
    assert.equal(deriveCurrentCapacitySeverity({ available: false, percent: null, config: cfg }), "UNAVAILABLE");

    const emptyState = createInitialVpsAlertState();
    const summary = summarizeMonitoredCapacities(fakeMetrics({ diskPct: 93.3, dbPct: 0.2 }), emptyState, cfg);
    assert.equal(summary.VPS_DISK.currentSeverity, "CRITICAL");
    assert.equal(summary.VPS_DISK.emailStatus, "PENDING");
    assert.equal(summary.POSTGRES_DATABASE.currentSeverity, "OK");
    assert.equal(summary.POSTGRES_DATABASE.emailStatus, "NOT_SENT");
  });

  test("CPU and Uptime labels follow strict semantics", () => {
    assert.equal(readCpuMetrics().label, "CPU load average");
    assert.equal(readUptimeMetrics().label, "Application process uptime");
  });
});

describe("Part B: Storage alert state machine, locking & hysteresis (16 specs)", () => {
  test("below 75% stays OK with zero emails sent; crosses 80% sends WARNING and suppresses repeat within 24h", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "vps-alert-1-"));
    try {
      const sent: Array<{ subject: string; to?: string }> = [];
      const mockSend = async (input: { subject: string; to?: string }) => {
        sent.push(input);
        return { ok: true };
      };
      const t0 = new Date("2026-12-07T06:00:00Z");
      const r0 = await evaluateVpsUsageAlerts({ metrics: fakeMetrics({ diskPct: 50, dbPct: 10 }), now: t0, sharedDir: dir, nodeEnv: "test", sendEmailFn: mockSend });
      assert.equal(r0.sent, false);
      assert.equal(sent.length, 0);

      const t1 = new Date("2026-12-07T07:00:00Z");
      const r1 = await evaluateVpsUsageAlerts({ metrics: fakeMetrics({ diskPct: 82, dbPct: 10 }), now: t1, sharedDir: dir, nodeEnv: "test", sendEmailFn: mockSend });
      assert.equal(r1.sent, true);
      assert.equal(sent.length, 1);
      assert.match(sent[0].subject, /^\[WARNING\]/);

      // Repeat within 24h at 82% suppressed
      const t2 = new Date("2026-12-07T12:00:00Z");
      const r2 = await evaluateVpsUsageAlerts({ metrics: fakeMetrics({ diskPct: 82, dbPct: 10 }), now: t2, sharedDir: dir, nodeEnv: "test", sendEmailFn: mockSend });
      assert.equal(r2.sent, false);
      assert.equal(sent.length, 1);

      // Escalate 82% -> 91% inside 24h fires CRITICAL immediately!
      const t3 = new Date("2026-12-07T13:00:00Z");
      const r3 = await evaluateVpsUsageAlerts({ metrics: fakeMetrics({ diskPct: 91, dbPct: 10 }), now: t3, sharedDir: dir, nodeEnv: "test", sendEmailFn: mockSend });
      assert.equal(r3.sent, true);
      assert.equal(sent.length, 2);
      assert.match(sent[1].subject, /^\[CRITICAL\]/);

      // Repeat at 91% inside 24h suppressed
      const t4 = new Date("2026-12-07T15:00:00Z");
      const r4 = await evaluateVpsUsageAlerts({ metrics: fakeMetrics({ diskPct: 91, dbPct: 10 }), now: t4, sharedDir: dir, nodeEnv: "test", sendEmailFn: mockSend });
      assert.equal(r4.sent, false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("hysteresis keeps warning active between 75-79.9% without re-alerting, resets strictly < 75%", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "vps-alert-2-"));
    try {
      let emails = 0;
      const mockSend = async () => {
        emails += 1;
        return { ok: true };
      };
      const t0 = new Date("2026-12-07T06:00:00Z");
      await evaluateVpsUsageAlerts({ metrics: fakeMetrics({ diskPct: 85 }), now: t0, sharedDir: dir, nodeEnv: "test", sendEmailFn: mockSend });
      assert.equal(emails, 1);

      // Fluctuate 85 -> 77 -> 84 within cooldown: hysteresis prevents duplicate spam
      await evaluateVpsUsageAlerts({ metrics: fakeMetrics({ diskPct: 77 }), now: new Date(t0.getTime() + 3600_000), sharedDir: dir, nodeEnv: "test", sendEmailFn: mockSend });
      await evaluateVpsUsageAlerts({ metrics: fakeMetrics({ diskPct: 84 }), now: new Date(t0.getTime() + 7200_000), sharedDir: dir, nodeEnv: "test", sendEmailFn: mockSend });
      assert.equal(emails, 1);

      // Drop below 75% (72%) -> reset to OK, next climb >= 80% fires fresh alert even inside 24h!
      const resetRes = await evaluateVpsUsageAlerts({ metrics: fakeMetrics({ diskPct: 72 }), now: new Date(t0.getTime() + 10_800_000), sharedDir: dir, nodeEnv: "test", sendEmailFn: mockSend });
      assert.equal(resetRes.state?.capacities.VPS_DISK.activeSeverity, "OK");

      const nextClimb = await evaluateVpsUsageAlerts({ metrics: fakeMetrics({ diskPct: 81 }), now: new Date(t0.getTime() + 14_400_000), sharedDir: dir, nodeEnv: "test", sendEmailFn: mockSend });
      assert.equal(nextClimb.sent, true);
      assert.equal(emails, 2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("combined simultaneous alert, failed email 15m retry, and transient PG error retention", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "vps-alert-3-"));
    try {
      let shouldFail = true;
      const subjects: string[] = [];
      const mockSend = async (input: { subject: string }) => {
        subjects.push(input.subject);
        return shouldFail ? { ok: false, error: "SMTP 503" } : { ok: true };
      };
      const t0 = new Date("2026-12-07T06:00:00Z");

      // Both VPS 83% and DB 86% fail email -> NOT marked sent, retry blocked for 15m
      const f1 = await evaluateVpsUsageAlerts({ metrics: fakeMetrics({ diskPct: 83, dbPct: 86 }), now: t0, sharedDir: dir, nodeEnv: "test", sendEmailFn: mockSend });
      assert.equal(f1.ok, false);
      assert.equal(f1.sent, false);
      assert.equal(f1.state?.capacities.VPS_DISK.lastWarningSentAt, null);

      const f2 = await evaluateVpsUsageAlerts({ metrics: fakeMetrics({ diskPct: 83, dbPct: 86 }), now: new Date(t0.getTime() + 5 * 60_000), sharedDir: dir, nodeEnv: "test", sendEmailFn: mockSend });
      assert.equal(f2.capacitiesDue.length, 0, "Blocked inside 15m failure retry window");

      // After 16m, delivery succeeds as ONE combined email covering BOTH capacities
      shouldFail = false;
      const okCombined = await evaluateVpsUsageAlerts({ metrics: fakeMetrics({ diskPct: 83, dbPct: 86 }), now: new Date(t0.getTime() + 16 * 60_000), sharedDir: dir, nodeEnv: "test", sendEmailFn: mockSend });
      assert.equal(okCombined.sent, true);
      assert.equal(okCombined.capacitiesDue.length, 2);
      assert.equal(subjects.length, 2);
      assert.match(subjects[1], /VPS Disk \(83%\) & Postgres DB \(86%\)/);

      // Transient PG query failure retains existing POSTGRES_DATABASE activeSeverity & timestamp!
      const pgDown = await evaluateVpsUsageAlerts({ metrics: fakeMetrics({ diskPct: 83, dbOk: false, dbPct: null }), now: new Date(t0.getTime() + 20 * 60_000), sharedDir: dir, nodeEnv: "test", sendEmailFn: mockSend });
      assert.equal(pgDown.state?.capacities.POSTGRES_DATABASE.activeSeverity, "WARNING");
      assert.ok(pgDown.state?.capacities.POSTGRES_DATABASE.lastWarningSentAt !== null);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("exclusive lock prevents concurrent workers and recovers stale locks cleanly", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "vps-lock-"));
    try {
      const { lockFile } = resolveAlertStatePaths({ sharedDir: dir, nodeEnv: "test" });
      await writeFile(lockFile, JSON.stringify({ pid: process.pid, startedAt: Date.now() }), "utf8");
      const blocked = await withVpsAlertLock(lockFile, async () => "ran");
      assert.equal(blocked, null, "Live lock skips cleanly");

      // Stale lock (old timestamp)
      await writeFile(lockFile, JSON.stringify({ pid: process.pid, startedAt: Date.now() - 300_000 }), "utf8");
      const recovered = await withVpsAlertLock(lockFile, async () => "recovered");
      assert.equal(recovered, "recovered");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("production fails closed without THABAAL_SHARED_DIR or on corrupt state JSON; manual test respects 5m cooldown & preserves live state", async () => {
    assert.throws(
      () => resolveAlertStatePaths({ nodeEnv: "production", sharedDir: "" }, { NODE_ENV: "production" }),
      /THABAAL_SHARED_DIR/,
    );

    const dir = await mkdtemp(path.join(os.tmpdir(), "vps-test-email-"));
    try {
      const t0 = new Date("2026-12-07T08:00:00Z");
      const testSubjects: string[] = [];
      const res1 = await sendTestVpsAlertEmail({
        metrics: fakeMetrics({ diskPct: 31, dbPct: 1 }),
        now: t0,
        sharedDir: dir,
        nodeEnv: "test",
        sendEmailFn: async (p) => {
          testSubjects.push(p.subject);
          return { ok: true };
        },
      });
      assert.equal(res1.ok, true);
      assert.match(testSubjects[0], /^\[TEST ALERT\]/);

      // Second test within 5m blocked cleanly with 429
      const res2 = await sendTestVpsAlertEmail({
        metrics: fakeMetrics(),
        now: new Date(t0.getTime() + 60_000),
        sharedDir: dir,
        nodeEnv: "test",
        sendEmailFn: async () => ({ ok: true }),
      });
      assert.equal(res2.ok, false);
      if (!res2.ok) assert.equal(res2.status, 429);

      // Corrupt JSON does NOT overwrite cleanly in read/eval
      const { stateFile } = resolveAlertStatePaths({ sharedDir: dir, nodeEnv: "test" });
      const beforeCorrupt = await readFile(stateFile, "utf8");
      assert.equal(JSON.parse(beforeCorrupt).capacities.VPS_DISK.activeSeverity, "OK");

      await writeFile(stateFile, "{CORRUPT_JSON", "utf8");
      await assert.rejects(() =>
        evaluateVpsUsageAlerts({ metrics: fakeMetrics(), sharedDir: dir, nodeEnv: "production" }),
      );
      assert.equal(await readFile(stateFile, "utf8"), "{CORRUPT_JSON", "Corrupt file untouched");
      void createInitialVpsAlertState;
      void getVpsAlertConfig;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
