"use client";

import type { ReactNode } from "react";
import { ChevronDown, ChevronUp, AlertTriangle, Plus, Trash2 } from "@/components/icons";
import type { CapturableFieldType, OverwritePolicy } from "@/lib/engine/field-registry";
import {
  FLOW_LIMITS,
  type AbSplitNode,
  type AiAgentNode,
  type BotEdge,
  type BotNode,
  type CallFlowNode,
  type ConditionCheck,
  type ConditionNode,
  type HttpRequestNode,
  type InteractiveListNode,
  type RequestLocationNode,
  type SendTemplateNode,
  type WaitNode,
  type WhatsappFlowNode,
} from "@/lib/engine/flow-schema";

export type ApprovedTemplateOption = {
  id: string;
  name: string;
  language: string;
  body: string;
  paramCount: number;
};

export type HttpConnectionOption = {
  id: string;
  name: string;
  allowedHosts: string[];
  allowedMethods: string[];
  hasSecret: boolean;
  active: boolean;
};

export type CapturableFieldOption = {
  key: string;
  label: string;
  type: CapturableFieldType;
  overwritePolicy: OverwritePolicy;
};

export type SubflowTargetOption = {
  id: string;
  name: string;
  status: string;
  version: number;
};

export type NodeEditorCommonProps = {
  node: BotNode;
  edges: BotEdge[];
  canManage: boolean;
  stepTargets: ReactNode;
  capturableFields: CapturableFieldOption[];
  approvedTemplates: ApprovedTemplateOption[];
  httpConnections: HttpConnectionOption[];
  availableFlows: SubflowTargetOption[];
  activeFlowId: string;
  tenantLlmEnabled: boolean;
  provider: "META" | "LOCAL";
  mutateNode: (nodeId: string, updater: (prev: BotNode) => BotNode) => void;
  setNodeEdge: (sourceNodeId: string, sourceHandle: string, targetNodeId: string) => void;
};

function findEdgeTarget(edges: BotEdge[], sourceNodeId: string, sourceHandle: string): string {
  return edges.find((e) => e.sourceNodeId === sourceNodeId && e.sourceHandle === sourceHandle)?.targetNodeId ?? "";
}

export function InteractiveListNodeEditor({
  node,
  edges,
  canManage,
  stepTargets,
  mutateNode,
  setNodeEdge,
}: NodeEditorCommonProps & { node: InteractiveListNode }) {
  const canAddRow = canManage && node.rows.length < FLOW_LIMITS.maxListRows;

  function moveRow(index: number, delta: -1 | 1) {
    const nextIdx = index + delta;
    if (nextIdx < 0 || nextIdx >= node.rows.length) return;
    mutateNode(node.id, (n) => {
      if (n.type !== "interactive_list") return n;
      const copy = [...n.rows];
      const [picked] = copy.splice(index, 1);
      copy.splice(nextIdx, 0, picked);
      return { ...n, rows: copy };
    });
  }

  return (
    <div className="mt-2.5 space-y-2.5">
      <div className="formgrid">
        <div className="field">
          <label>Header Text (optional, max 60)</label>
          <input
            type="text"
            value={node.header ?? ""}
            maxLength={FLOW_LIMITS.maxHeaderChars}
            disabled={!canManage}
            placeholder="Optional bold list title"
            onChange={(e) =>
              mutateNode(node.id, (n) => (n.type === "interactive_list" ? { ...n, header: e.target.value || null } : n))
            }
          />
        </div>
        <div className="field">
          <label>List Button Label (max 20 chars)</label>
          <input
            type="text"
            value={node.buttonLabel}
            maxLength={FLOW_LIMITS.maxListButtonChars}
            disabled={!canManage}
            onChange={(e) =>
              mutateNode(node.id, (n) => (n.type === "interactive_list" ? { ...n, buttonLabel: e.target.value } : n))
            }
          />
        </div>
      </div>

      <div className="formgrid">
        <div className="field">
          <label>Prompt Body</label>
          <textarea
            rows={2}
            value={node.body}
            maxLength={FLOW_LIMITS.maxBodyChars}
            disabled={!canManage}
            onChange={(e) =>
              mutateNode(node.id, (n) => (n.type === "interactive_list" ? { ...n, body: e.target.value } : n))
            }
          />
        </div>
        <div className="field">
          <label>Footer Text (optional, max 60)</label>
          <input
            type="text"
            value={node.footer ?? ""}
            maxLength={FLOW_LIMITS.maxFooterChars}
            disabled={!canManage}
            placeholder="{shop}"
            onChange={(e) =>
              mutateNode(node.id, (n) => (n.type === "interactive_list" ? { ...n, footer: e.target.value || null } : n))
            }
          />
        </div>
      </div>

      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="text-xs font-semibold">
            List Options ({node.rows.length}/{FLOW_LIMITS.maxListRows})
          </label>
          {canAddRow && (
            <button
              type="button"
              className="btn sm ghost"
              onClick={() =>
                mutateNode(node.id, (n) => {
                  if (n.type !== "interactive_list" || n.rows.length >= FLOW_LIMITS.maxListRows) return n;
                  const used = new Set(n.rows.map((r) => r.id));
                  let idx = n.rows.length + 1;
                  while (used.has(`row${idx}`)) idx++;
                  return {
                    ...n,
                    rows: [...n.rows, { id: `row${idx}`, title: `Option ${idx}`, description: "" }],
                  };
                })
              }
            >
              <Plus aria-hidden style={{ width: 13, height: 13 }} />
              Add Row
            </button>
          )}
        </div>

        {node.rows.map((r, ri) => (
          <div key={r.id} className="rounded-control border border-line bg-sunken/30 p-2 space-y-1.5">
            <div className="grid gap-2 sm:grid-cols-[1fr_1fr_auto] items-center">
              <input
                type="text"
                aria-label={`List option ${ri + 1} title`}
                value={r.title}
                maxLength={FLOW_LIMITS.maxListRowTitleChars}
                disabled={!canManage}
                placeholder="Option title (max 24 chars)"
                onChange={(e) =>
                  mutateNode(node.id, (n) =>
                    n.type === "interactive_list"
                      ? { ...n, rows: n.rows.map((x, j) => (j === ri ? { ...x, title: e.target.value } : x)) }
                      : n,
                  )
                }
              />
              <select
                aria-label={`List option ${ri + 1} target step`}
                value={findEdgeTarget(edges, node.id, `row:${r.id}`)}
                disabled={!canManage}
                onChange={(e) => setNodeEdge(node.id, `row:${r.id}`, e.target.value)}
              >
                {stepTargets}
              </select>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  className="btn sm ghost"
                  disabled={!canManage || ri === 0}
                  aria-label={`Move option ${ri + 1} up`}
                  onClick={() => moveRow(ri, -1)}
                >
                  <ChevronUp aria-hidden style={{ width: 13, height: 13 }} />
                </button>
                <button
                  type="button"
                  className="btn sm ghost"
                  disabled={!canManage || ri === node.rows.length - 1}
                  aria-label={`Move option ${ri + 1} down`}
                  onClick={() => moveRow(ri, 1)}
                >
                  <ChevronDown aria-hidden style={{ width: 13, height: 13 }} />
                </button>
                {node.rows.length > 1 && (
                  <button
                    type="button"
                    className="btn sm ghost"
                    disabled={!canManage}
                    aria-label={`Delete list option ${ri + 1}`}
                    onClick={() => {
                      setNodeEdge(node.id, `row:${r.id}`, "");
                      mutateNode(node.id, (n) =>
                        n.type === "interactive_list" ? { ...n, rows: n.rows.filter((_, j) => j !== ri) } : n,
                      );
                    }}
                  >
                    <Trash2 aria-hidden style={{ width: 13, height: 13 }} />
                  </button>
                )}
              </div>
            </div>
            <input
              type="text"
              aria-label={`List option ${ri + 1} description`}
              value={r.description ?? ""}
              maxLength={FLOW_LIMITS.maxListRowDescChars}
              disabled={!canManage}
              placeholder="Optional description (max 72 chars)"
              onChange={(e) =>
                mutateNode(node.id, (n) =>
                  n.type === "interactive_list"
                    ? {
                        ...n,
                        rows: n.rows.map((x, j) => (j === ri ? { ...x, description: e.target.value || null } : x)),
                      }
                    : n,
                )
              }
            />
          </div>
        ))}
      </div>
    </div>
  );
}

export function ConditionNodeEditor({
  node,
  edges,
  canManage,
  stepTargets,
  mutateNode,
  setNodeEdge,
}: NodeEditorCommonProps & { node: ConditionNode }) {
  return (
    <div className="mt-2.5 formgrid">
      <div className="field">
        <label>Condition Check</label>
        <select
          value={node.check}
          disabled={!canManage}
          onChange={(e) =>
            mutateNode(node.id, (n) =>
              n.type === "condition" ? { ...n, check: e.target.value as ConditionCheck } : n,
            )
          }
        >
          <option value="shop_open">Shop Open Hours Now</option>
          <option value="has_tag">Customer Has Tag</option>
          <option value="has_open_order">Customer Has Active Order</option>
          <option value="language_ta">Wrote in Tamil</option>
        </select>
      </div>
      {node.check === "has_tag" && (
        <div className="field">
          <label>Tag Value to Match</label>
          <input
            type="text"
            aria-label="Condition customer tag"
            value={node.checkValue ?? ""}
            disabled={!canManage}
            placeholder="vip-buyer"
            onChange={(e) =>
              mutateNode(node.id, (n) =>
                n.type === "condition" ? { ...n, checkValue: e.target.value || null } : n,
              )
            }
          />
        </div>
      )}
      <div className="field">
        <label>If True -&gt;</label>
        <select
          value={findEdgeTarget(edges, node.id, "true")}
          disabled={!canManage}
          onChange={(e) => setNodeEdge(node.id, "true", e.target.value)}
        >
          {stepTargets}
        </select>
      </div>
      <div className="field">
        <label>If False -&gt;</label>
        <select
          value={findEdgeTarget(edges, node.id, "false")}
          disabled={!canManage}
          onChange={(e) => setNodeEdge(node.id, "false", e.target.value)}
        >
          {stepTargets}
        </select>
      </div>
    </div>
  );
}

export function AiAgentNodeEditor({
  node,
  edges,
  canManage,
  stepTargets,
  tenantLlmEnabled,
  mutateNode,
  setNodeEdge,
}: NodeEditorCommonProps & { node: AiAgentNode }) {
  const exits = node.exits ?? [];

  return (
    <div className="mt-2.5 space-y-2.5">
      {!tenantLlmEnabled && (
        <div className="rounded-control border border-amber-500/35 bg-amber-500/10 px-2.5 py-2 text-xs flex items-center gap-2">
          <AlertTriangle aria-hidden style={{ width: 14, height: 14 }} />
          <span>Tenant LLM is currently off in Workspace Settings — this step will safely route to the handoff path until enabled by an Admin.</span>
        </div>
      )}
      <div className="field">
        <label>Bounded System Goal (strictly answered from verified FAQs & docs only)</label>
        <textarea
          rows={2}
          value={node.systemGoal}
          maxLength={600}
          disabled={!canManage}
          onChange={(e) =>
            mutateNode(node.id, (n) => (n.type === "ai_agent" ? { ...n, systemGoal: e.target.value } : n))
          }
        />
      </div>
      <div className="formgrid">
        <div className="field">
          <label>AI Welcome Prompt (optional)</label>
          <input
            type="text"
            value={node.welcomePrompt ?? ""}
            maxLength={400}
            disabled={!canManage}
            placeholder="Ask me any question about timings or delivery!"
            onChange={(e) =>
              mutateNode(node.id, (n) =>
                n.type === "ai_agent" ? { ...n, welcomePrompt: e.target.value || null } : n,
              )
            }
          />
        </div>
        <div className="field">
          <label>Max AI Turns Before Escalation (1–4)</label>
          <input
            type="number"
            min={1}
            max={4}
            value={node.maxAiTurns ?? 3}
            disabled={!canManage}
            onChange={(e) => {
              const clamped = Math.max(1, Math.min(4, Math.round(Number(e.target.value) || 3)));
              mutateNode(node.id, (n) => (n.type === "ai_agent" ? { ...n, maxAiTurns: clamped } : n));
            }}
          />
        </div>
      </div>

      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="text-xs font-semibold">Allowed Intent Exits ({exits.length}/6)</label>
          {canManage && exits.length < 6 && (
            <button
              type="button"
              className="btn sm ghost"
              onClick={() =>
                mutateNode(node.id, (n) => {
                  if (n.type !== "ai_agent" || (n.exits?.length ?? 0) >= 6) return n;
                  const existingIds = new Set((n.exits ?? []).map((x) => x.id));
                  let idx = (n.exits?.length ?? 0) + 1;
                  while (existingIds.has(`exit_${idx}`)) idx++;
                  return {
                    ...n,
                    exits: [...(n.exits ?? []), { id: `exit_${idx}`, label: `Route ${idx}` }],
                  };
                })
              }
            >
              <Plus aria-hidden style={{ width: 13, height: 13 }} />
              Add Intent Exit
            </button>
          )}
        </div>

        {exits.map((ex, ei) => (
          <div key={`${ex.id}-${ei}`} className="grid gap-2 sm:grid-cols-[120px_1fr_1fr_auto] items-center">
            <input
              type="text"
              value={ex.id}
              aria-label={`Intent exit ${ei + 1} id`}
              disabled={!canManage}
              placeholder="exit_id"
              onChange={(e) => {
                const nextId = e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, "").slice(0, 32);
                mutateNode(node.id, (n) =>
                  n.type === "ai_agent"
                    ? { ...n, exits: (n.exits ?? []).map((x, j) => (j === ei ? { ...x, id: nextId } : x)) }
                    : n,
                );
              }}
            />
            <input
              type="text"
              value={ex.label}
              aria-label={`Intent exit ${ei + 1} label`}
              disabled={!canManage}
              placeholder="When customer wants to order"
              onChange={(e) =>
                mutateNode(node.id, (n) =>
                  n.type === "ai_agent"
                    ? { ...n, exits: (n.exits ?? []).map((x, j) => (j === ei ? { ...x, label: e.target.value } : x)) }
                    : n,
                )
              }
            />
            <select
              aria-label={`Intent exit ${ei + 1} target step`}
              value={findEdgeTarget(edges, node.id, ex.id)}
              disabled={!canManage}
              onChange={(e) => setNodeEdge(node.id, ex.id, e.target.value)}
            >
              {stepTargets}
            </select>
            {exits.length > 0 && (
              <button
                type="button"
                className="btn sm ghost"
                disabled={!canManage}
                aria-label={`Remove intent exit ${ex.id}`}
                onClick={() => {
                  setNodeEdge(node.id, ex.id, "");
                  mutateNode(node.id, (n) =>
                    n.type === "ai_agent"
                      ? { ...n, exits: (n.exits ?? []).filter((_, j) => j !== ei) }
                      : n,
                  );
                }}
              >
                <Trash2 aria-hidden style={{ width: 13, height: 13 }} />
              </button>
            )}
          </div>
        ))}
      </div>

      <div className="formgrid">
        <div className="field">
          <label>Mandatory Handoff Path -&gt;</label>
          <select
            aria-label="AI agent handoff target"
            value={findEdgeTarget(edges, node.id, "handoff")}
            disabled={!canManage}
            onChange={(e) => setNodeEdge(node.id, "handoff", e.target.value)}
          >
            {stepTargets}
          </select>
        </div>
        <div className="field">
          <label>Fallback Path (optional) -&gt;</label>
          <select
            aria-label="AI agent fallback target"
            value={findEdgeTarget(edges, node.id, "fallback")}
            disabled={!canManage}
            onChange={(e) => setNodeEdge(node.id, "fallback", e.target.value)}
          >
            {stepTargets}
          </select>
        </div>
      </div>
    </div>
  );
}

export function RequestLocationNodeEditor({
  node,
  edges,
  canManage,
  stepTargets,
  capturableFields,
  mutateNode,
  setNodeEdge,
}: NodeEditorCommonProps & { node: RequestLocationNode }) {
  return (
    <div className="mt-2.5 space-y-2.5">
      <div className="field">
        <label>Location Request Message</label>
        <textarea
          rows={2}
          value={node.promptText}
          maxLength={FLOW_LIMITS.maxBodyChars}
          disabled={!canManage}
          onChange={(e) =>
            mutateNode(node.id, (n) => (n.type === "request_location" ? { ...n, promptText: e.target.value } : n))
          }
        />
      </div>
      <div className="formgrid">
        <div className="field">
          <label>Save Pin to CRM Field (with confirmation guard)</label>
          <select
            value={node.saveField ?? ""}
            disabled={!canManage}
            onChange={(e) =>
              mutateNode(node.id, (n) =>
                n.type === "request_location" ? { ...n, saveField: e.target.value || null } : n,
              )
            }
          >
            <option value="">-- Attach to Handoff Summary Only --</option>
            {capturableFields.map((f) => (
              <option key={f.key} value={f.key}>
                {f.label} ({f.key})
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label>Customer Tag Applied (optional)</label>
          <input
            type="text"
            value={node.applyTag ?? ""}
            disabled={!canManage}
            placeholder="location-shared"
            onChange={(e) =>
              mutateNode(node.id, (n) =>
                n.type === "request_location" ? { ...n, applyTag: e.target.value || null } : n,
              )
            }
          />
        </div>
        <div className="field">
          <label>Invalid Text Retry Prompt (optional)</label>
          <input
            type="text"
            value={node.invalidRetryText ?? ""}
            disabled={!canManage}
            placeholder="Please tap Send location so we receive your map pin."
            onChange={(e) =>
              mutateNode(node.id, (n) =>
                n.type === "request_location" ? { ...n, invalidRetryText: e.target.value || null } : n,
              )
            }
          />
        </div>
      </div>
      <div className="formgrid">
        <div className="field">
          <label>When Pin Received -&gt;</label>
          <select
            aria-label="Location success target"
            value={findEdgeTarget(edges, node.id, "success")}
            disabled={!canManage}
            onChange={(e) => setNodeEdge(node.id, "success", e.target.value)}
          >
            {stepTargets}
          </select>
        </div>
        <div className="field">
          <label>If Cancelled / Retries Exhausted -&gt;</label>
          <select
            aria-label="Location cancel target"
            value={findEdgeTarget(edges, node.id, "cancel")}
            disabled={!canManage}
            onChange={(e) => setNodeEdge(node.id, "cancel", e.target.value)}
          >
            {stepTargets}
          </select>
        </div>
      </div>
    </div>
  );
}

export function WhatsappFlowNodeEditor({
  node,
  edges,
  canManage,
  stepTargets,
  capturableFields,
  provider,
  mutateNode,
  setNodeEdge,
}: NodeEditorCommonProps & { node: WhatsappFlowNode }) {
  return (
    <div className="mt-2.5 space-y-2.5">
      {provider === "LOCAL" && (
        <div className="rounded-control border border-red-500/35 bg-red-500/10 px-2.5 py-2 text-xs flex items-center gap-2">
          <AlertTriangle aria-hidden style={{ width: 14, height: 14 }} />
          <span>WhatsApp Flows require Meta Cloud API and are blocked on WAHA.</span>
        </div>
      )}
      <div className="field">
        <label>Message Body Above Flow Button</label>
        <textarea
          rows={2}
          value={node.body}
          maxLength={FLOW_LIMITS.maxBodyChars}
          disabled={!canManage}
          onChange={(e) =>
            mutateNode(node.id, (n) => (n.type === "whatsapp_flow" ? { ...n, body: e.target.value } : n))
          }
        />
      </div>
      <div className="formgrid">
        <div className="field">
          <label>Published Meta Flow ID</label>
          <input
            type="text"
            value={node.metaFlowId}
            disabled={!canManage}
            placeholder="123456789012345"
            onChange={(e) =>
              mutateNode(node.id, (n) => (n.type === "whatsapp_flow" ? { ...n, metaFlowId: e.target.value } : n))
            }
          />
        </div>
        <div className="field">
          <label>Button Label (max 30 chars)</label>
          <input
            type="text"
            value={node.ctaText}
            maxLength={30}
            disabled={!canManage}
            placeholder="Open Form"
            onChange={(e) =>
              mutateNode(node.id, (n) => (n.type === "whatsapp_flow" ? { ...n, ctaText: e.target.value } : n))
            }
          />
        </div>
        <div className="field">
          <label>Initial Screen Name (optional)</label>
          <input
            type="text"
            value={node.initialScreen ?? "START"}
            disabled={!canManage}
            placeholder="START"
            onChange={(e) =>
              mutateNode(node.id, (n) =>
                n.type === "whatsapp_flow" ? { ...n, initialScreen: e.target.value || null } : n,
              )
            }
          />
        </div>
        <div className="field">
          <label>Save Form Summary to CRM Field</label>
          <select
            value={node.saveField ?? ""}
            disabled={!canManage}
            onChange={(e) =>
              mutateNode(node.id, (n) =>
                n.type === "whatsapp_flow" ? { ...n, saveField: e.target.value || null } : n,
              )
            }
          >
            <option value="">-- Attach to Handoff Summary Only --</option>
            {capturableFields.map((f) => (
              <option key={f.key} value={f.key}>
                {f.label} ({f.key})
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className="formgrid">
        <div className="field">
          <label>Footer (optional, max 60)</label>
          <input
            type="text"
            value={node.footer ?? ""}
            maxLength={FLOW_LIMITS.maxFooterChars}
            disabled={!canManage}
            onChange={(e) =>
              mutateNode(node.id, (n) =>
                n.type === "whatsapp_flow" ? { ...n, footer: e.target.value || null } : n,
              )
            }
          />
        </div>
        <div className="field">
          <label>When Submitted -&gt;</label>
          <select
            aria-label="WhatsApp Flow submitted target"
            value={findEdgeTarget(edges, node.id, "submitted")}
            disabled={!canManage}
            onChange={(e) => setNodeEdge(node.id, "submitted", e.target.value)}
          >
            {stepTargets}
          </select>
        </div>
        <div className="field">
          <label>If Cancelled -&gt;</label>
          <select
            aria-label="WhatsApp Flow cancel target"
            value={findEdgeTarget(edges, node.id, "cancel")}
            disabled={!canManage}
            onChange={(e) => setNodeEdge(node.id, "cancel", e.target.value)}
          >
            {stepTargets}
          </select>
        </div>
      </div>
    </div>
  );
}

export function SendTemplateNodeEditor({
  node,
  edges,
  canManage,
  stepTargets,
  approvedTemplates,
  provider,
  mutateNode,
  setNodeEdge,
}: NodeEditorCommonProps & { node: SendTemplateNode }) {
  const matchedTpl = approvedTemplates.find((t) => t.name === node.templateName) ?? null;
  const params = node.bodyParams ?? [];

  return (
    <div className="mt-2.5 space-y-2.5">
      {provider === "LOCAL" && (
        <div className="rounded-control border border-red-500/35 bg-red-500/10 px-2.5 py-2 text-xs flex items-center gap-2">
          <AlertTriangle aria-hidden style={{ width: 14, height: 14 }} />
          <span>Meta Approved Templates require Meta Cloud API (WAHA cannot submit paid Meta template payloads).</span>
        </div>
      )}
      <div className="formgrid">
        <div className="field">
          <label>Approved Meta Template</label>
          {approvedTemplates.length > 0 ? (
            <select
              value={matchedTpl ? node.templateName : "__custom__"}
              disabled={!canManage}
              onChange={(e) => {
                const pickedName = e.target.value;
                if (pickedName === "__custom__") return;
                const found = approvedTemplates.find((t) => t.name === pickedName);
                mutateNode(node.id, (n) => {
                  if (n.type !== "send_template") return n;
                  const count = found?.paramCount ?? 0;
                  const nextParams = Array.from({ length: count }, (_, i) => n.bodyParams?.[i] ?? (i === 0 ? "{name}" : ""));
                  return {
                    ...n,
                    templateName: pickedName,
                    language: found?.language ?? n.language ?? "en",
                    bodyParams: nextParams,
                  };
                });
              }}
            >
              <option value="__custom__">-- Custom / Exact Template Name --</option>
              {approvedTemplates.map((t) => (
                <option key={t.id} value={t.name}>
                  {t.name} ({t.language})
                </option>
              ))}
            </select>
          ) : (
            <input
              type="text"
              value={node.templateName}
              disabled={!canManage}
              placeholder="order_followup"
              onChange={(e) =>
                mutateNode(node.id, (n) =>
                  n.type === "send_template" ? { ...n, templateName: e.target.value.trim().toLowerCase() } : n,
                )
              }
            />
          )}
        </div>
        <div className="field">
          <label>Template Name (snake_case)</label>
          <input
            type="text"
            aria-label="Meta template exact name"
            value={node.templateName}
            disabled={!canManage}
            onChange={(e) =>
              mutateNode(node.id, (n) =>
                n.type === "send_template" ? { ...n, templateName: e.target.value.trim().toLowerCase() } : n,
              )
            }
          />
        </div>
        <div className="field">
          <label>Template Language Code</label>
          <input
            type="text"
            value={node.language ?? matchedTpl?.language ?? "en"}
            disabled={!canManage}
            placeholder="en / en_US / ta"
            onChange={(e) =>
              mutateNode(node.id, (n) => (n.type === "send_template" ? { ...n, language: e.target.value || null } : n))
            }
          />
        </div>
        <div className="field">
          <label>Then go to step -&gt;</label>
          <select
            aria-label="Template next step target"
            value={findEdgeTarget(edges, node.id, "next")}
            disabled={!canManage}
            onChange={(e) => setNodeEdge(node.id, "next", e.target.value)}
          >
            {stepTargets}
          </select>
        </div>
      </div>

      {matchedTpl && <p className="muted small rounded bg-sunken/40 p-2">{matchedTpl.body}</p>}

      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <label className="text-xs font-semibold">Template Body Variables ({params.length}/10)</label>
          {canManage && params.length < 10 && (
            <button
              type="button"
              className="btn sm ghost"
              onClick={() =>
                mutateNode(node.id, (n) =>
                  n.type === "send_template"
                    ? { ...n, bodyParams: [...(n.bodyParams ?? []), ""] }
                    : n,
                )
              }
            >
              <Plus aria-hidden style={{ width: 13, height: 13 }} />
              Add Param
            </button>
          )}
        </div>
        {params.map((val, pi) => (
          <div key={pi} className="flex items-center gap-2">
            <span className="pill mute">{`{{${pi + 1}}}`}</span>
            <input
              type="text"
              value={val}
              disabled={!canManage}
              placeholder={pi === 0 ? "{name} or {delivery_pincode}" : "Variable text"}
              onChange={(e) =>
                mutateNode(node.id, (n) =>
                  n.type === "send_template"
                    ? { ...n, bodyParams: (n.bodyParams ?? []).map((x, j) => (j === pi ? e.target.value : x)) }
                    : n,
                )
              }
            />
            <button
              type="button"
              className="btn sm ghost"
              disabled={!canManage}
              onClick={() =>
                mutateNode(node.id, (n) =>
                  n.type === "send_template"
                    ? { ...n, bodyParams: (n.bodyParams ?? []).filter((_, j) => j !== pi) }
                    : n,
                )
              }
            >
              <Trash2 aria-hidden style={{ width: 13, height: 13 }} />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

export function WaitNodeEditor({
  node,
  edges,
  canManage,
  stepTargets,
  mutateNode,
  setNodeEdge,
}: NodeEditorCommonProps & { node: WaitNode }) {
  const unit: "days" | "hours" | "minutes" =
    node.delayMinutes >= 1440 && node.delayMinutes % 1440 === 0
      ? "days"
      : node.delayMinutes >= 60 && node.delayMinutes % 60 === 0
        ? "hours"
        : "minutes";
  const displayVal = unit === "days" ? node.delayMinutes / 1440 : unit === "hours" ? node.delayMinutes / 60 : node.delayMinutes;

  return (
    <div className="mt-2.5 space-y-2.5">
      <div className="formgrid">
        <div className="field">
          <label>Wait Duration (1 min – 7 days max)</label>
          <div className="flex gap-2">
            <input
              type="number"
              min={1}
              max={unit === "days" ? 7 : unit === "hours" ? 168 : 10080}
              value={displayVal}
              disabled={!canManage}
              onChange={(e) => {
                const raw = Math.max(1, Math.round(Number(e.target.value) || 1));
                const mult = unit === "days" ? 1440 : unit === "hours" ? 60 : 1;
                const mins = Math.max(1, Math.min(10080, raw * mult));
                mutateNode(node.id, (n) => (n.type === "wait" ? { ...n, delayMinutes: mins } : n));
              }}
            />
            <select
              aria-label="Wait unit"
              value={unit}
              disabled={!canManage}
              style={{ width: 110 }}
              onChange={(e) => {
                const nextU = e.target.value as "minutes" | "hours" | "days";
                const mult = nextU === "days" ? 1440 : nextU === "hours" ? 60 : 1;
                const nextMins = Math.max(1, Math.min(10080, Math.round(displayVal) * mult));
                mutateNode(node.id, (n) => (n.type === "wait" ? { ...n, delayMinutes: nextMins } : n));
              }}
            >
              <option value="minutes">Minutes</option>
              <option value="hours">Hours</option>
              <option value="days">Days</option>
            </select>
          </div>
        </div>
        <div className="field">
          <label>When Delay Completes -&gt;</label>
          <select
            aria-label="Wait resumed target"
            value={findEdgeTarget(edges, node.id, "resumed")}
            disabled={!canManage}
            onChange={(e) => setNodeEdge(node.id, "resumed", e.target.value)}
          >
            {stepTargets}
          </select>
        </div>
      </div>
      <div className="rounded-control border border-amber-500/35 bg-amber-500/10 px-2.5 py-2 text-xs text-ink">
        <strong>24h Window Compliance:</strong> Wait pauses safely cancel if the customer messages first. If 24 hours pass before wake-up, only an <strong>Approved Template</strong> step can send; free-form messages and buttons are suppressed automatically.
      </div>
    </div>
  );
}

export function HttpRequestNodeEditor({
  node,
  edges,
  canManage,
  stepTargets,
  capturableFields,
  httpConnections,
  mutateNode,
  setNodeEdge,
}: NodeEditorCommonProps & { node: HttpRequestNode }) {
  const activeConns = httpConnections.filter((c) => c.active);
  const selectedConn = httpConnections.find((c) => c.id === node.connectionId) ?? null;

  return (
    <div className="mt-2.5 space-y-2.5">
      {activeConns.length === 0 && (
        <div className="rounded-control border border-amber-500/35 bg-amber-500/10 px-2.5 py-2 text-xs flex items-center gap-2">
          <AlertTriangle aria-hidden style={{ width: 14, height: 14 }} />
          <span>Register an allowlisted HTTP Connector in the <strong>Connectors &amp; Keys</strong> tab first to enable external API steps.</span>
        </div>
      )}
      <div className="formgrid">
        <div className="field">
          <label>Allowed HTTP Connector</label>
          <select
            aria-label="HTTP connector selection"
            value={node.connectionId}
            disabled={!canManage}
            onChange={(e) => {
              const cid = e.target.value;
              const conn = httpConnections.find((c) => c.id === cid);
              mutateNode(node.id, (n) => {
                if (n.type !== "http_request") return n;
                const firstHost = conn?.allowedHosts[0];
                const shouldAutofillUrl = !n.url || n.url.includes("api.example.com");
                return {
                  ...n,
                  connectionId: cid,
                  url: shouldAutofillUrl && firstHost ? `https://${firstHost}/webhook` : n.url,
                };
              });
            }}
          >
            <option value="">-- Select Approved Connector --</option>
            {httpConnections.map((c) => (
              <option key={c.id} value={c.id} disabled={!c.active}>
                {c.name} ({c.allowedHosts.join(", ")}{c.active ? "" : " - inactive"})
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label>Method</label>
          <select
            value={node.method}
            disabled={!canManage}
            onChange={(e) =>
              mutateNode(node.id, (n) =>
                n.type === "http_request" ? { ...n, method: e.target.value as "GET" | "POST" } : n,
              )
            }
          >
            <option value="POST" disabled={selectedConn ? !selectedConn.allowedMethods.includes("POST") : false}>
              POST
            </option>
            <option value="GET" disabled={selectedConn ? !selectedConn.allowedMethods.includes("GET") : false}>
              GET
            </option>
          </select>
        </div>
      </div>

      <div className="formgrid">
        <div className="field">
          <label>HTTPS Endpoint URL (must match connector host)</label>
          <input
            type="url"
            value={node.url}
            disabled={!canManage}
            placeholder="https://api.yourdomain.com/order-status"
            onChange={(e) =>
              mutateNode(node.id, (n) => (n.type === "http_request" ? { ...n, url: e.target.value } : n))
            }
          />
        </div>
        <div className="field">
          <label>Extract Response JSON Key (optional)</label>
          <input
            type="text"
            value={node.extractField ?? ""}
            disabled={!canManage}
            placeholder="tracking_url or status"
            onChange={(e) =>
              mutateNode(node.id, (n) =>
                n.type === "http_request" ? { ...n, extractField: e.target.value || null } : n,
              )
            }
          />
        </div>
        <div className="field">
          <label>Save Extracted Value to CRM Field (optional)</label>
          <select
            value={node.saveField ?? ""}
            disabled={!canManage}
            onChange={(e) =>
              mutateNode(node.id, (n) =>
                n.type === "http_request" ? { ...n, saveField: e.target.value || null } : n,
              )
            }
          >
            <option value="">-- Only Use Inside {"{field}"} / Handoff --</option>
            {capturableFields.map((f) => (
              <option key={f.key} value={f.key}>
                {f.label} ({f.key})
              </option>
            ))}
          </select>
        </div>
      </div>

      {node.method === "POST" && (
        <div className="field">
          <label>JSON Body Template (tokens: {"{name}"}, {"{shop}"}, {"{locale}"}, {"{today}"}, {"{field:key}"})</label>
          <textarea
            rows={2}
            value={node.bodyTemplate ?? '{"customer":"{name}"}'}
            disabled={!canManage}
            onChange={(e) =>
              mutateNode(node.id, (n) =>
                n.type === "http_request" ? { ...n, bodyTemplate: e.target.value || null } : n,
              )
            }
          />
        </div>
      )}

      <div className="formgrid">
        <div className="field">
          <label>On Success -&gt;</label>
          <select
            aria-label="HTTP success target"
            value={findEdgeTarget(edges, node.id, "success")}
            disabled={!canManage}
            onChange={(e) => setNodeEdge(node.id, "success", e.target.value)}
          >
            {stepTargets}
          </select>
        </div>
        <div className="field">
          <label>On Error / Timeout -&gt;</label>
          <select
            aria-label="HTTP failed target"
            value={findEdgeTarget(edges, node.id, "failed")}
            disabled={!canManage}
            onChange={(e) => setNodeEdge(node.id, "failed", e.target.value)}
          >
            {stepTargets}
          </select>
        </div>
      </div>
    </div>
  );
}

export function AbSplitNodeEditor({
  node,
  edges,
  canManage,
  stepTargets,
  mutateNode,
  setNodeEdge,
}: NodeEditorCommonProps & { node: AbSplitNode }) {
  const variants = node.variants ?? [];
  const totalWeight = variants.reduce((s, v) => s + Math.max(0, Number(v.weight) || 0), 0) || 1;

  return (
    <div className="mt-2.5 space-y-2.5">
      <div className="field">
        <label>Experiment ID (alphanumeric, e.g. welcome_cta_test)</label>
        <input
          type="text"
          value={node.experimentId}
          disabled={!canManage}
          placeholder="welcome_test_v1"
          onChange={(e) => {
            const clean = e.target.value.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40);
            mutateNode(node.id, (n) => (n.type === "ab_split" ? { ...n, experimentId: clean } : n));
          }}
        />
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <label className="text-xs font-semibold">Sticky Variants ({variants.length}/4)</label>
          {canManage && variants.length < 4 && (
            <button
              type="button"
              className="btn sm ghost"
              onClick={() =>
                mutateNode(node.id, (n) => {
                  if (n.type !== "ab_split" || n.variants.length >= 4) return n;
                  const used = new Set(n.variants.map((v) => v.id));
                  let idx = n.variants.length + 1;
                  while (used.has(`v${idx}`)) idx++;
                  return {
                    ...n,
                    variants: [...n.variants, { id: `v${idx}`, label: `Variant ${idx}`, weight: 50 }],
                  };
                })
              }
            >
              <Plus aria-hidden style={{ width: 13, height: 13 }} />
              Add Variant
            </button>
          )}
        </div>

        {variants.map((v, vi) => {
          const share = Math.round(((Number(v.weight) || 0) / totalWeight) * 100);
          return (
            <div key={v.id} className="grid gap-2 sm:grid-cols-[1fr_92px_1fr_auto] items-center">
              <input
                type="text"
                aria-label={`Variant ${vi + 1} label`}
                value={v.label}
                disabled={!canManage}
                onChange={(e) =>
                  mutateNode(node.id, (n) =>
                    n.type === "ab_split"
                      ? { ...n, variants: n.variants.map((x, j) => (j === vi ? { ...x, label: e.target.value } : x)) }
                      : n,
                  )
                }
              />
              <div className="flex items-center gap-1">
                <input
                  type="number"
                  min={1}
                  max={100}
                  aria-label={`Variant ${vi + 1} weight`}
                  value={v.weight}
                  disabled={!canManage}
                  onChange={(e) => {
                    const w = Math.max(1, Math.min(100, Math.round(Number(e.target.value) || 50)));
                    mutateNode(node.id, (n) =>
                      n.type === "ab_split"
                        ? { ...n, variants: n.variants.map((x, j) => (j === vi ? { ...x, weight: w } : x)) }
                        : n,
                    );
                  }}
                />
                <span className="muted text-[11px]">{share}%</span>
              </div>
              <select
                aria-label={`Variant ${vi + 1} target step`}
                value={findEdgeTarget(edges, node.id, `var:${v.id}`)}
                disabled={!canManage}
                onChange={(e) => setNodeEdge(node.id, `var:${v.id}`, e.target.value)}
              >
                {stepTargets}
              </select>
              {variants.length > 2 && (
                <button
                  type="button"
                  className="btn sm ghost"
                  disabled={!canManage}
                  onClick={() => {
                    setNodeEdge(node.id, `var:${v.id}`, "");
                    mutateNode(node.id, (n) =>
                      n.type === "ab_split" ? { ...n, variants: n.variants.filter((_, j) => j !== vi) } : n,
                    );
                  }}
                >
                  <Trash2 aria-hidden style={{ width: 13, height: 13 }} />
                </button>
              )}
            </div>
          );
        })}
      </div>
      <p className="muted small">
        Customers stay pinned to their assigned variant across retries and Wait resumes. Opt-out and consent steps cannot be A/B randomized.
      </p>
    </div>
  );
}

export function CallFlowNodeEditor({
  node,
  edges,
  canManage,
  stepTargets,
  availableFlows,
  activeFlowId,
  mutateNode,
  setNodeEdge,
}: NodeEditorCommonProps & { node: CallFlowNode }) {
  const choices = availableFlows.filter((f) => f.id !== activeFlowId);

  return (
    <div className="mt-2.5 space-y-2.5">
      <div className="formgrid">
        <div className="field">
          <label>Target Published Subflow (same workspace only, max depth 3)</label>
          <select
            aria-label="Target subflow selection"
            value={node.targetFlowId}
            disabled={!canManage}
            onChange={(e) =>
              mutateNode(node.id, (n) => (n.type === "call_flow" ? { ...n, targetFlowId: e.target.value } : n))
            }
          >
            <option value="">-- Pick a Published Subflow --</option>
            {choices.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name} ({f.status === "PUBLISHED" ? `LIVE v${f.version}` : f.status})
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label>When Subflow Returns -&gt;</label>
          <select
            aria-label="Subflow returned target"
            value={findEdgeTarget(edges, node.id, "returned")}
            disabled={!canManage}
            onChange={(e) => setNodeEdge(node.id, "returned", e.target.value)}
          >
            {stepTargets}
          </select>
        </div>
        <div className="field">
          <label>On Subflow Error / Fallback -&gt;</label>
          <select
            aria-label="Subflow handoff target"
            value={findEdgeTarget(edges, node.id, "handoff")}
            disabled={!canManage}
            onChange={(e) => setNodeEdge(node.id, "handoff", e.target.value)}
          >
            {stepTargets}
          </select>
        </div>
      </div>
    </div>
  );
}

/** Modular registry mapping node types handled in external editor panels cleanly. */
export function renderModularNodeEditor(props: NodeEditorCommonProps): ReactNode | null {
  switch (props.node.type) {
    case "interactive_list":
      return <InteractiveListNodeEditor {...props} node={props.node} />;
    case "condition":
      return <ConditionNodeEditor {...props} node={props.node} />;
    case "ai_agent":
      return <AiAgentNodeEditor {...props} node={props.node} />;
    case "request_location":
      return <RequestLocationNodeEditor {...props} node={props.node} />;
    case "whatsapp_flow":
      return <WhatsappFlowNodeEditor {...props} node={props.node} />;
    case "send_template":
      return <SendTemplateNodeEditor {...props} node={props.node} />;
    case "wait":
      return <WaitNodeEditor {...props} node={props.node} />;
    case "http_request":
      return <HttpRequestNodeEditor {...props} node={props.node} />;
    case "ab_split":
      return <AbSplitNodeEditor {...props} node={props.node} />;
    case "call_flow":
      return <CallFlowNodeEditor {...props} node={props.node} />;
    default:
      return null;
  }
}
