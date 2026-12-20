"use client";

import type { BotGraphV1, BotNode } from "@/lib/engine/flow-schema";

export type NodeMetricMap = Record<string, number>;
export type VersionNodeFunnelStat = {
  uniqueSessions: number;
  visits: number;
  dropOffPct?: number | null;
};

function shortHandleLabel(handle: string, srcNode: BotNode): string {
  if (handle === "next") return "next";
  if (handle.startsWith("btn:")) {
    const id = handle.slice(4);
    const title = srcNode.type === "interactive_buttons" ? srcNode.buttons.find((b) => b.id === id)?.title : null;
    return (title || id).slice(0, 12);
  }
  if (handle.startsWith("row:")) {
    const id = handle.slice(4);
    const title = srcNode.type === "interactive_list" ? srcNode.rows.find((r) => r.id === id)?.title : null;
    return (title || id).slice(0, 12);
  }
  if (handle.startsWith("var:")) {
    const id = handle.slice(4);
    const lbl = srcNode.type === "ab_split" ? srcNode.variants.find((v) => v.id === id)?.label : null;
    return (lbl || id).slice(0, 12);
  }
  return handle.slice(0, 12);
}

type PositionedNode = {
  node: BotNode;
  level: number;
  lane: number;
  x: number;
  y: number;
};

/** Computes deterministic BFS tiers for clean left-to-right visual flow rendering without dragging hazards. */
function layoutFlowLevels(graph: BotGraphV1): { positioned: PositionedNode[]; width: number; height: number } {
  const levels = new Map<string, number>();
  const queue: { id: string; level: number }[] = graph.startNodeId ? [{ id: graph.startNodeId, level: 0 }] : [];

  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (levels.has(cur.id)) continue;
    levels.set(cur.id, cur.level);
    for (const e of graph.edges) {
      if (e.sourceNodeId === cur.id && !levels.has(e.targetNodeId)) {
        queue.push({ id: e.targetNodeId, level: Math.min(cur.level + 1, 10) });
      }
    }
  }

  // Place disconnected draft nodes cleanly at tail tier
  let maxLvl = 0;
  for (const v of levels.values()) maxLvl = Math.max(maxLvl, v);
  for (const n of graph.nodes) {
    if (!levels.has(n.id)) levels.set(n.id, maxLvl + 1);
  }

  const byLevel = new Map<number, BotNode[]>();
  for (const n of graph.nodes) {
    const lvl = levels.get(n.id) ?? 0;
    const list = byLevel.get(lvl) ?? [];
    list.push(n);
    byLevel.set(lvl, list);
  }

  const colW = 190;
  const rowH = 74;
  const padX = 16;
  const padY = 16;
  let maxLanes = 1;
  let highestLevel = 0;

  const positioned: PositionedNode[] = [];
  for (const [lvl, list] of [...byLevel.entries()].sort((a, b) => a[0] - b[0])) {
    highestLevel = Math.max(highestLevel, lvl);
    maxLanes = Math.max(maxLanes, list.length);
    list.forEach((node, lane) => {
      positioned.push({
        node,
        level: lvl,
        lane,
        x: padX + lvl * colW,
        y: padY + lane * rowH,
      });
    });
  }

  return {
    positioned,
    width: Math.max(320, padX * 2 + (highestLevel + 1) * colW - 24),
    height: Math.max(100, padY * 2 + maxLanes * rowH - 12),
  };
}

export function FlowMap({
  graph,
  isPublishedView,
  nodeCounts,
  versionNodeStats,
  onSelectNode,
}: {
  graph: BotGraphV1;
  isPublishedView: boolean;
  nodeCounts: NodeMetricMap;
  versionNodeStats?: Record<string, VersionNodeFunnelStat>;
  onSelectNode: (nodeId: string) => void;
}) {
  const { positioned, width, height } = layoutFlowLevels(graph);
  const posById = new Map(positioned.map((p) => [p.node.id, p]));
  const boxW = 158;
  const boxH = 56;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="muted">
          Interactive Flow Diagram (click any step box to focus &amp; edit)
        </span>
        <span className={`pill ${isPublishedView ? "ok" : "mute"}`}>
          {isPublishedView ? "LIVE SNAPSHOT" : "DRAFT"} · {graph.nodes.length} steps
        </span>
      </div>

      {/* Desktop/Tablet interactive SVG diagram inside bounded container (zero page horizontal overflow) */}
      <div className="hidden sm:block w-full overflow-x-auto rounded-control border border-line bg-sunken/35 p-2">
        <svg
          width={width}
          height={height + 14}
          viewBox={`0 0 ${width} ${height + 14}`}
          role="img"
          aria-label="Interactive chatbot flow map"
          style={{ display: "block", maxWidth: "100%", height: "auto", minWidth: Math.min(width, 480) }}
        >
          <defs>
            <marker id="flow-arrowhead" markerWidth="8" markerHeight="6" refX="7" refY="3" orient="auto">
              <path d="M 0 0 L 8 3 L 0 6 z" fill="currentColor" fillOpacity={0.55} />
            </marker>
          </defs>
          {graph.edges.map((e, edgeIdx) => {
            const src = posById.get(e.sourceNodeId);
            const tgt = posById.get(e.targetNodeId);
            if (!src || !tgt) return null;
            const isBackLoop = tgt.x <= src.x;
            const x1 = src.x + boxW;
            const y1 = src.y + boxH / 2;
            const x2 = isBackLoop ? tgt.x + boxW / 2 : tgt.x;
            const y2 = isBackLoop ? tgt.y : tgt.y + boxH / 2;
            const cx = (x1 + x2) / 2;
            const d = isBackLoop
              ? `M ${src.x + boxW / 2} ${src.y} C ${src.x + boxW / 2} ${Math.max(4, Math.min(src.y, tgt.y) - 24 - (edgeIdx % 3) * 8)}, ${x2} ${Math.max(4, Math.min(src.y, tgt.y) - 24 - (edgeIdx % 3) * 8)}, ${x2} ${y2}`
              : `M ${x1} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${x2} ${y2}`;
            const lx = isBackLoop ? (src.x + tgt.x + boxW) / 2 : cx;
            const ly = isBackLoop ? Math.max(12, Math.min(src.y, tgt.y) - 16) : (y1 + y2) / 2 - 4 + ((edgeIdx % 2) * 10 - 5);
            const lbl = shortHandleLabel(e.sourceHandle, src.node);
            return (
              <g key={e.id}>
                <path
                  d={d}
                  fill="none"
                  stroke={e.sourceHandle === "false" || e.sourceHandle === "failed" || e.sourceHandle === "cancel" ? "#ef4444" : "currentColor"}
                  strokeOpacity={0.42}
                  strokeWidth={1.7}
                  markerEnd="url(#flow-arrowhead)"
                />
                {lbl && lbl !== "next" && (
                  <text x={lx} y={ly} fontSize={9} textAnchor="middle" fill="currentColor" opacity={0.72}>
                    {lbl}
                  </text>
                )}
              </g>
            );
          })}

          {positioned.map(({ node, x, y }) => {
            const isStart = node.id === graph.startNodeId;
            const isHandoff = node.type === "handoff";
            const funnelStat = versionNodeStats?.[node.id];
            const sessCount = funnelStat?.uniqueSessions ?? nodeCounts[node.id] ?? 0;
            const dropText = funnelStat?.dropOffPct != null && funnelStat.dropOffPct > 0 ? ` · -${funnelStat.dropOffPct}%` : "";
            return (
              <g
                key={node.id}
                transform={`translate(${x}, ${y})`}
                role="button"
                tabIndex={0}
                aria-label={`Jump to step ${node.label}`}
                style={{ cursor: "pointer" }}
                onClick={() => onSelectNode(node.id)}
                onKeyDown={(ev) => {
                  if (ev.key === "Enter" || ev.key === " ") {
                    ev.preventDefault();
                    onSelectNode(node.id);
                  }
                }}
              >
                <rect
                  width={boxW}
                  height={boxH}
                  rx={10}
                  fill="var(--card, #ffffff)"
                  stroke={isHandoff ? "#16a34a" : isStart ? "#eab308" : "rgba(128,128,128,0.35)"}
                  strokeWidth={isStart || isHandoff ? 2 : 1.2}
                />
                <text x={10} y={20} fontSize={11} fontWeight={700} fill="currentColor">
                  {(node.label || node.type).slice(0, 20)}
                </text>
                <text x={10} y={39} fontSize={10} fill="currentColor" opacity={0.68}>
                  {node.type.replace("_", " ")}
                  {sessCount > 0 ? ` · ${sessCount} sess${dropText}` : ""}
                </text>
              </g>
            );
          })}
        </svg>
      </div>

      {/* Mobile accessible vertical tree fallback (zero horizontal overflow) */}
      <div className="sm:hidden space-y-1.5">
        {positioned.map(({ node, level }) => {
          const funnelStat = versionNodeStats?.[node.id];
          const hits = funnelStat?.uniqueSessions ?? nodeCounts[node.id] ?? 0;
          const outLinks = graph.edges
            .filter((e) => e.sourceNodeId === node.id)
            .map((e) => {
              const targetLbl = graph.nodes.find((n) => n.id === e.targetNodeId)?.label ?? e.targetNodeId;
              return `${shortHandleLabel(e.sourceHandle, node)} -> ${targetLbl}`;
            });
          return (
            <button
              key={node.id}
              type="button"
              className="btn sm ghost w-full flex-col items-stretch text-left"
              style={{ paddingLeft: 10 + level * 8 }}
              onClick={() => onSelectNode(node.id)}
            >
              <div className="flex w-full items-center justify-between gap-2">
                <span className="truncate font-semibold">
                  {node.id === graph.startNodeId ? "START: " : ""}
                  {node.label}
                </span>
                <span className="pill mute">{hits > 0 ? `${hits} sess` : node.type}</span>
              </div>
              {outLinks.length > 0 && (
                <span className="text-[11px] muted truncate block mt-0.5">
                  {outLinks.slice(0, 2).join(" | ")}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
