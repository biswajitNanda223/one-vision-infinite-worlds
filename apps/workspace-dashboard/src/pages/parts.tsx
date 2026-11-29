import type { ReactNode } from "react";
import type { Async } from "../hooks.ts";
import { formatBytes, formatPercent } from "../lib/format.ts";
import { layoutPlan, NODE_H, NODE_W } from "../lib/graph-layout.ts";
import type { GraphNode } from "../lib/graph-layout.ts";
import { explain } from "../lib/api.ts";
import type { FileState, Inclusion } from "../lib/api.ts";

export function Load<T>({
  state,
  children,
}: {
  state: Async<T>;
  children: (d: T) => ReactNode;
}) {
  if (state.error !== undefined && state.data === undefined) {
    return (
      <div className="notice error" role="alert">
        {explain(state.error)} <button onClick={state.reload}>Retry</button>
      </div>
    );
  }
  if (state.data === undefined) return <output className="muted">Loading…</output>;
  return <>{children(state.data)}</>;
}

export const STATE_LABEL: Record<FileState | "mixed", string> = {
  local: "On disk",
  remote: "Remote only",
  modified: "Modified",
  added: "Added",
  deleted: "Deleted",
  mixed: "Partly on disk",
};

const STATE_ICON: Record<FileState | "mixed", string> = {
  local: "●",
  remote: "☁",
  modified: "✎",
  added: "＋",
  deleted: "✕",
  mixed: "◐",
};

/** A state is NEVER conveyed by colour alone: icon + text label + colour. */
export function StateBadge({ state }: { state: FileState | "mixed" }) {
  return (
    <span className={`state ${state}`} title={STATE_LABEL[state]}>
      <span aria-hidden="true">{STATE_ICON[state]}</span> {STATE_LABEL[state]}
    </span>
  );
}

/** What you DOWNLOAD versus what the whole repository weighs. The point of the product, in one bar. */
export function SizeBar({
  part,
  whole,
  label,
}: {
  part: number;
  whole: number;
  label: string;
}) {
  const pct = whole > 0 ? Math.max(0.5, Math.min(100, (part / whole) * 100)) : 0;
  return (
    <div className="sizebar">
      <div className="track" aria-hidden="true">
        <div className="fill" style={{ width: `${pct}%` }} />
      </div>
      <p>
        <strong>{formatBytes(part)}</strong> of {formatBytes(whole)}{" "}
        <span className="muted">
          ({formatPercent(part, whole)}) {label}
        </span>
      </p>
    </div>
  );
}

const REASON_LABEL: Record<Inclusion["reason"], string> = {
  selected: "Selected",
  dependency: "Dependency",
  manual: "Added by you",
  always: "Always included",
  "declared-include": "Declared include",
};

export function DependencyGraph({ inclusions }: { inclusions: Inclusion[] }) {
  const nodes: GraphNode[] = inclusions.map((i) => ({
    id: i.project ?? `path:${i.path}`,
    label: i.path,
    reason: i.reason,
    via: i.via.length > 0 ? i.via : [i.project ?? `path:${i.path}`],
  }));
  const layout = layoutPlan(nodes);
  const byId = new Map(layout.nodes.map((n) => [n.id, n]));
  return (
    <figure className="graph">
      <svg
        width={layout.width}
        height={layout.height}
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        role="img"
        aria-label="Dependency graph of the workspace"
      >
        <defs>
          <marker
            id="arrow"
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="7"
            markerHeight="7"
            orient="auto-start-reverse"
          >
            <path d="M0 0L10 5L0 10z" className="arrowhead" />
          </marker>
        </defs>
        {layout.edges.map((e) => {
          const a = byId.get(e.from);
          const b = byId.get(e.to);
          if (!a || !b) return null;
          return (
            <path
              key={`${e.from}>${e.to}`}
              className="edge"
              d={`M${a.x + NODE_W} ${a.y + NODE_H / 2} C ${a.x + NODE_W + 35} ${a.y + NODE_H / 2}, ${b.x - 35} ${b.y + NODE_H / 2}, ${b.x} ${b.y + NODE_H / 2}`}
              markerEnd="url(#arrow)"
            />
          );
        })}
        {layout.nodes.map((n) => (
          <g
            key={n.id}
            transform={`translate(${n.x} ${n.y})`}
            className={`gnode ${n.reason}`}
          >
            <title>{`${n.label}: ${REASON_LABEL[n.reason]}`}</title>
            <rect width={NODE_W} height={NODE_H} rx="8" />
            <text x="10" y={NODE_H / 2 + 4}>
              {n.label.length > 22 ? `…${n.label.slice(-21)}` : n.label}
            </text>
          </g>
        ))}
      </svg>
      <figcaption>
        {(Object.keys(REASON_LABEL) as Inclusion["reason"][]).map((r) => (
          <span key={r} className={`key ${r}`}>
            {REASON_LABEL[r]}
          </span>
        ))}
      </figcaption>
    </figure>
  );
}

export function InclusionList({ inclusions }: { inclusions: Inclusion[] }) {
  return (
    <ul className="inclusions">
      {inclusions.map((i) => (
        <li key={i.path}>
          <code>{i.path}</code>{" "}
          <span className={`key ${i.reason}`}>{REASON_LABEL[i.reason]}</span>
          <p className="muted">{i.explanation}</p>
        </li>
      ))}
    </ul>
  );
}
