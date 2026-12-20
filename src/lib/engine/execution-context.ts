/**
 * Server-side Chatbot V3-0 execution envelope, immutable version hashing,
 * global kill-switch evaluation, and append-only telemetry persistence.
 */

import "server-only";
import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { db } from "../db";
import type { BotGraphV1 } from "./flow-schema";
import type { FlowTranslationsMap } from "./i18n-flow";

export type ExecutionMode = "LIVE" | "SHADOW" | "SANDBOX";

export interface BotExecutionContext {
  tenantId: string;
  conversationId: string;
  inboundEventId: string;
  sessionId: string;
  flowId: string;
  flowVersion: number;
  nodeId: string;
  locale: string;
  timezone: string;
  countryCode: string;
  currencyCode: string;
  automationMode: "legacy" | "shadow" | "engine";
  executionMode: ExecutionMode;
  executionLimits: {
    remainingTransitions: number;
    remainingAiTurns: number;
    remainingExternalActions: number;
    remainingExecutionMs: number;
  };
  policy: {
    optedOut: boolean;
    serviceWindowOpen: boolean;
    humanPaused: boolean;
    tenantEnabled: boolean;
    globalEngineEnabled: boolean;
  };
}

export type BotNodeMetricEventType =
  | "NODE_ENTERED"
  | "NODE_COMPLETED"
  | "BUTTON_SELECTED"
  | "VALIDATION_FAILED"
  | "NODE_FAILED"
  | "FLOW_COMPLETED"
  | "HANDOFF";

export interface BotActionEnvelope {
  actionId: string;
  tenantId: string;
  sessionId: string;
  flowId: string;
  flowVersion: number;
  nodeId: string;
  actionType: "WHATSAPP_SEND" | "AI_REQUEST" | "HTTP_REQUEST" | "PUSH_SHEET" | "SCHEDULE_WAIT" | "ORDER_ACTION" | "MEDIA_PROCESSING";
  payload: unknown;
  createdAt: string;
}

/** Platform-wide emergency kill switch (blocks automated live execution across all tenants instantly). */
export function isGlobalBotEngineEnabled(): boolean {
  return process.env.BOT_ENGINE_GLOBAL_DISABLED !== "1";
}

/** Canonical deterministic SHA-256 digest of flow nodes, edges, and localized overlays. */
export function hashBotGraph(graph: BotGraphV1, translations?: FlowTranslationsMap | null): string {
  const stable = JSON.stringify({
    schemaVersion: graph.schemaVersion ?? 1,
    startNodeId: graph.startNodeId,
    nodes: graph.nodes,
    edges: graph.edges,
    translations: translations ?? null,
  });
  return createHash("sha256").update(stable).digest("hex");
}

/** Server-constructed context strictly derived from authenticated tenant & live DB policy state. */
export function buildBotExecutionContext(opts: {
  tenantId: string;
  conversationId: string;
  inboundEventId: string;
  sessionId: string;
  flowId: string;
  flowVersion: number;
  nodeId: string;
  locale: string;
  timezone: string;
  countryCode: string;
  currencyCode: string;
  automationMode: "legacy" | "shadow" | "engine";
  executionMode: ExecutionMode;
  optedOut: boolean;
  serviceWindowOpen: boolean;
  humanPaused: boolean;
}): BotExecutionContext {
  const globalEngineEnabled = isGlobalBotEngineEnabled();
  const tenantEnabled = opts.automationMode !== "legacy";
  return {
    tenantId: opts.tenantId,
    conversationId: opts.conversationId,
    inboundEventId: opts.inboundEventId,
    sessionId: opts.sessionId,
    flowId: opts.flowId,
    flowVersion: opts.flowVersion,
    nodeId: opts.nodeId,
    locale: opts.locale,
    timezone: opts.timezone,
    countryCode: opts.countryCode,
    currencyCode: opts.currencyCode,
    automationMode: opts.automationMode,
    executionMode: opts.executionMode,
    executionLimits: {
      remainingTransitions: 25,
      remainingAiTurns: 4,
      remainingExternalActions: 3,
      remainingExecutionMs: 15_000,
    },
    policy: {
      optedOut: opts.optedOut,
      serviceWindowOpen: opts.serviceWindowOpen,
      humanPaused: opts.humanPaused,
      tenantEnabled,
      globalEngineEnabled,
    },
  };
}

/** Records append-only per-node metrics idempotently (zero customer message text stored). */
export async function recordNodeMetricsBatch(opts: {
  clientId: string;
  flowId: string;
  flowVersion: number;
  sessionId: string;
  inboundEventId: string;
  locale?: string;
  events: { nodeId: string; event: BotNodeMetricEventType; metadata?: Record<string, unknown> }[];
  now?: Date;
}): Promise<void> {
  if (!opts.events.length) return;
  const occurredAt = opts.now ?? new Date();
  await db.botNodeMetric
    .createMany({
      data: opts.events.map((ev, idx) => ({
        clientId: opts.clientId,
        flowId: opts.flowId,
        flowVersion: opts.flowVersion,
        nodeId: ev.nodeId,
        sessionId: opts.sessionId,
        inboundEventId: opts.inboundEventId,
        event: ev.event,
        locale: opts.locale ?? null,
        metadata: ev.metadata ? (ev.metadata as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
        idempotencyKey: `${opts.clientId}:${opts.inboundEventId}:${ev.nodeId}:${ev.event}:${idx}`.slice(0, 180),
        occurredAt,
      })),
      skipDuplicates: true,
    })
    .catch((err) => {
      console.warn("[BotNodeMetric] Non-blocking metric insert failed:", err instanceof Error ? err.message : String(err));
    });
}
