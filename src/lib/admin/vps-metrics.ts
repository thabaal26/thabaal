import "server-only";
import { readFile, statfs } from "node:fs/promises";
import os from "node:os";
import { db } from "@/lib/db";

export type VpsDiskMetrics = {
  available: boolean;
  mountPath: string;
  totalBytes: number;
  usedBytes: number;
  freeBytes: number;
  availableBytes: number;
  usedPercent: number;
  error?: string;
};

export type VpsMemoryMetrics = {
  source: "proc_meminfo" | "os_freemem";
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
  usedPercent: number;
};

export type VpsCpuMetrics = {
  loadAvg1m: number;
  loadAvg5m: number;
  loadAvg15m: number;
  cpuCount: number;
  label: "CPU load average";
};

export type VpsUptimeMetrics = {
  applicationSeconds: number;
  hostSeconds: number;
  nodeVersion: string;
  pid: number;
  label: "Application process uptime";
};

export type PostgresTableSize = {
  tableName: string;
  totalBytes: number;
  tableBytes: number;
  indexBytes: number;
};

export type PostgresHealthMetrics = {
  available: boolean;
  databaseName: string | null;
  databaseSizeBytes: number | null;
  configuredLimitBytes: number | null;
  configuredLimitMb: number | null;
  budgetPercent: number | null;
  budgetLabel: string;
  connections: {
    total: number;
    active: number;
    idle: number;
    maxConnections: number | null;
  } | null;
  topTables: PostgresTableSize[];
  topTablesCachedAt?: string | null;
  error?: string;
};

export type VpsMetricsSnapshot = {
  hostName: string;
  sampledAt: string;
  capturedAt: string;
  disk: VpsDiskMetrics;
  memory: VpsMemoryMetrics;
  cpu: VpsCpuMetrics;
  uptime: VpsUptimeMetrics;
  postgres: PostgresHealthMetrics;
};

export const TOP_TABLES_CACHE_TTL_MS = 5 * 60_000;
let topTablesCache: { fetchedAtMs: number; fetchedAtIso: string; rows: PostgresTableSize[] } | null = null;

export function clearTopTablesCacheForTest() {
  topTablesCache = null;
}

/**
 * Pure parser for Linux `/proc/meminfo` (values reported in kB).
 * Uses `MemAvailable` so kernel page cache is never miscounted as used memory.
 */
export function parseProcMeminfo(raw: string): { totalBytes: number; availableBytes: number; usedBytes: number; usedPercent: number } | null {
  let totalKb: number | null = null;
  let availableKb: number | null = null;
  for (const line of raw.split(/\r?\n/)) {
    const match = /^(MemTotal|MemAvailable):\s+(\d+)\s+kB/i.exec(line.trim());
    if (!match) continue;
    const kb = Number(match[2]);
    if (!Number.isFinite(kb)) continue;
    if (match[1].toLowerCase() === "memtotal") totalKb = kb;
    else if (match[1].toLowerCase() === "memavailable") availableKb = kb;
  }
  if (totalKb === null || availableKb === null || totalKb <= 0) return null;
  const totalBytes = totalKb * 1024;
  const availableBytes = Math.min(totalBytes, Math.max(0, availableKb * 1024));
  const usedBytes = Math.max(0, totalBytes - availableBytes);
  const usedPercent = Math.round((usedBytes / totalBytes) * 1000) / 10;
  return { totalBytes, availableBytes, usedBytes, usedPercent };
}

/**
 * Parses soft database budget env (`DB_STORAGE_LIMIT_MB`).
 * Returns `null` when unconfigured or invalid so UI renders "Unconfigured / Unavailable" rather than 0%.
 */
export function parseDbStorageLimitMb(rawValue = process.env.DB_STORAGE_LIMIT_MB): number | null {
  if (!rawValue) return null;
  const trimmed = rawValue.trim();
  if (!trimmed) return null;
  const mb = Number(trimmed);
  if (!Number.isFinite(mb) || mb <= 0) return null;
  return mb;
}

export async function readDiskMetrics(
  mountPath = "/",
  statfsFn: (target: string) => Promise<{ bsize: number | bigint; blocks: number | bigint; bfree: number | bigint; bavail: number | bigint }> = (
    p,
  ) => statfs(p),
): Promise<VpsDiskMetrics> {
  try {
    const target = process.platform === "win32" && mountPath === "/" ? process.cwd() : mountPath;
    const st = await statfsFn(target);
    const bsize = Number(st.bsize);
    const blocks = Number(st.blocks);
    const bfree = Number(st.bfree);
    const bavail = Number(st.bavail);
    const totalBytes = Math.max(0, blocks * bsize);
    const freeBytes = Math.max(0, bfree * bsize);
    const availableBytes = Math.max(0, bavail * bsize);
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    const usedPercent = totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 1000) / 10 : 0;
    return {
      available: true,
      mountPath: target,
      totalBytes,
      usedBytes,
      freeBytes,
      availableBytes,
      usedPercent,
    };
  } catch (error) {
    return {
      available: false,
      mountPath,
      totalBytes: 0,
      usedBytes: 0,
      freeBytes: 0,
      availableBytes: 0,
      usedPercent: 0,
      error: error instanceof Error ? error.message : "Filesystem stats unavailable",
    };
  }
}

export async function readMemoryMetrics(readProcMeminfo = () => readFile("/proc/meminfo", "utf8")): Promise<VpsMemoryMetrics> {
  try {
    const raw = await readProcMeminfo();
    const parsed = parseProcMeminfo(raw);
    if (parsed) {
      return {
        source: "proc_meminfo",
        ...parsed,
      };
    }
  } catch {
    // Non-Linux environment falls back cleanly to os.freemem / os.totalmem
  }
  const totalBytes = os.totalmem();
  const availableBytes = os.freemem();
  const usedBytes = Math.max(0, totalBytes - availableBytes);
  const usedPercent = totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 1000) / 10 : 0;
  return {
    source: "os_freemem",
    totalBytes,
    usedBytes,
    availableBytes,
    usedPercent,
  };
}

export function readCpuMetrics(): VpsCpuMetrics {
  const [loadAvg1m, loadAvg5m, loadAvg15m] = os.loadavg();
  const cpuCount = typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
  return {
    loadAvg1m: Math.round(loadAvg1m * 100) / 100,
    loadAvg5m: Math.round(loadAvg5m * 100) / 100,
    loadAvg15m: Math.round(loadAvg15m * 100) / 100,
    cpuCount: Math.max(1, cpuCount),
    label: "CPU load average",
  };
}

export function readUptimeMetrics(): VpsUptimeMetrics {
  return {
    applicationSeconds: Math.max(0, Math.floor(process.uptime())),
    hostSeconds: Math.max(0, Math.floor(os.uptime())),
    nodeVersion: process.version,
    pid: process.pid,
    label: "Application process uptime",
  };
}

export async function readPostgresMetrics(
  limitMb = parseDbStorageLimitMb(),
  opts: { bypassTableCache?: boolean; nowMs?: number } = {},
): Promise<PostgresHealthMetrics> {
  const configuredLimitMb = limitMb;
  const configuredLimitBytes = configuredLimitMb !== null ? Math.round(configuredLimitMb * 1024 * 1024) : null;
  const budgetLabel =
    configuredLimitMb !== null
      ? `Monitoring budget (${configuredLimitMb >= 1024 ? `${(configuredLimitMb / 1024).toFixed(1).replace(/\.0$/, "")} GiB` : `${configuredLimitMb} MiB`})`
      : "Unconfigured / Unavailable";

  try {
    const nowMs = opts.nowMs ?? Date.now();
    const useCachedTables =
      !opts.bypassTableCache &&
      topTablesCache !== null &&
      nowMs - topTablesCache.fetchedAtMs < TOP_TABLES_CACHE_TTL_MS;

    const [dbSizeRows, topTableRows, connRows, maxConnRows] = await Promise.all([
      db.$queryRaw<Array<{ size_bytes: bigint | number; db_name: string }>>`
        SELECT pg_database_size(current_database())::bigint AS size_bytes,
               current_database()::text AS db_name
      `,
      useCachedTables
        ? Promise.resolve(null)
        : db.$queryRaw<
            Array<{
              table_name: string;
              total_bytes: bigint | number;
              table_bytes: bigint | number;
              index_bytes: bigint | number;
            }>
          >`
            SELECT (schemaname || '.' || relname)::text AS table_name,
                   pg_total_relation_size(relid)::bigint AS total_bytes,
                   pg_relation_size(relid)::bigint AS table_bytes,
                   pg_indexes_size(relid)::bigint AS index_bytes
            FROM pg_stat_user_tables
            ORDER BY pg_total_relation_size(relid) DESC
            LIMIT 10
          `,
      db.$queryRaw<Array<{ total: number; active: number; idle: number }>>`
        SELECT COUNT(*)::int AS total,
               COUNT(*) FILTER (WHERE state = 'active')::int AS active,
               COUNT(*) FILTER (WHERE state = 'idle')::int AS idle
        FROM pg_stat_activity
        WHERE datname = current_database()
      `,
      db.$queryRaw<Array<{ max_connections: number }>>`
        SELECT setting::int AS max_connections
        FROM pg_settings
        WHERE name = 'max_connections'
      `,
    ]);

    const sizeRaw = dbSizeRows[0]?.size_bytes ?? 0;
    const databaseSizeBytes = Number(sizeRaw);
    const databaseName = dbSizeRows[0]?.db_name ?? null;
    const budgetPercent =
      configuredLimitBytes && configuredLimitBytes > 0
        ? Math.round((databaseSizeBytes / configuredLimitBytes) * 1000) / 10
        : null;

    let topTables: PostgresTableSize[];
    let topTablesCachedAt: string;
    if (useCachedTables && topTablesCache) {
      topTables = topTablesCache.rows;
      topTablesCachedAt = topTablesCache.fetchedAtIso;
    } else {
      topTables = (topTableRows ?? []).map((row) => ({
        tableName: row.table_name,
        totalBytes: Number(row.total_bytes),
        tableBytes: Number(row.table_bytes),
        indexBytes: Number(row.index_bytes),
      }));
      topTablesCachedAt = new Date(nowMs).toISOString();
      topTablesCache = { fetchedAtMs: nowMs, fetchedAtIso: topTablesCachedAt, rows: topTables };
    }

    const conn = connRows[0];
    const maxConnections = maxConnRows[0]?.max_connections ?? null;

    return {
      available: true,
      databaseName,
      databaseSizeBytes,
      configuredLimitBytes,
      configuredLimitMb,
      budgetPercent,
      budgetLabel,
      connections: conn
        ? {
            total: Number(conn.total),
            active: Number(conn.active),
            idle: Number(conn.idle),
            maxConnections: maxConnections !== null ? Number(maxConnections) : null,
          }
        : null,
      topTables,
      topTablesCachedAt,
    };
  } catch (error) {
    return {
      available: false,
      databaseName: null,
      databaseSizeBytes: null,
      configuredLimitBytes,
      configuredLimitMb,
      budgetPercent: null,
      budgetLabel,
      connections: null,
      topTables: [],
      topTablesCachedAt: null,
      error: error instanceof Error ? error.message.split("\n")[0] : "PostgreSQL metrics unavailable",
    };
  }
}

export async function collectVpsMetrics(opts: { bypassTableCache?: boolean } = {}): Promise<VpsMetricsSnapshot> {
  const [disk, memory, postgres] = await Promise.all([
    readDiskMetrics("/"),
    readMemoryMetrics(),
    readPostgresMetrics(parseDbStorageLimitMb(), opts),
  ]);
  const nowIso = new Date().toISOString();
  return {
    hostName: os.hostname(),
    sampledAt: nowIso,
    capturedAt: nowIso,
    disk,
    memory,
    cpu: readCpuMetrics(),
    uptime: readUptimeMetrics(),
    postgres,
  };
}
