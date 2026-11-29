export interface GraphNode {
  id: string;
  label: string;
  /** Why it is in the workspace: drives colour. */
  reason: "selected" | "dependency" | "manual" | "always" | "declared-include";
  /** Chain from a selected root to this node, inclusive. */
  via: string[];
}

export interface PlacedNode extends GraphNode {
  x: number;
  y: number;
  depth: number;
}

export interface PlacedEdge {
  from: string;
  to: string;
}

export interface Layout {
  nodes: PlacedNode[];
  edges: PlacedEdge[];
  width: number;
  height: number;
}

export const NODE_W = 168;
export const NODE_H = 34;
const COL_GAP = 70;
const ROW_GAP = 14;
const PAD = 12;

/**
 * Layered left-to-right layout: column = dependency depth (roots on the left). The depth of a node
 * is `via.length - 1`, which the resolver already computed as the SHORTEST chain, so no graph
 * algorithm is needed here and the picture always agrees with the explanation text.
 * Edges connect consecutive members of each node's chain.
 */
export function layoutPlan(nodes: GraphNode[]): Layout {
  const columns = new Map<number, GraphNode[]>();
  for (const n of nodes) {
    const depth =
      n.reason === "dependency" || n.reason === "selected"
        ? Math.max(0, n.via.length - 1)
        : 0;
    columns.set(depth, [...(columns.get(depth) ?? []), n]);
  }
  const placed: PlacedNode[] = [];
  let tallest = 0;
  const depths = [...columns.keys()].sort((a, b) => a - b);
  for (const depth of depths) {
    const col = columns.get(depth)!.sort((a, b) => a.label.localeCompare(b.label));
    col.forEach((n, i) =>
      placed.push({
        ...n,
        depth,
        x: PAD + depth * (NODE_W + COL_GAP),
        y: PAD + i * (NODE_H + ROW_GAP),
      }),
    );
    tallest = Math.max(tallest, col.length);
  }
  const edges = new Map<string, PlacedEdge>();
  const known = new Set(placed.map((n) => n.id));
  for (const n of placed) {
    for (let i = 1; i < n.via.length; i++) {
      const [from, to] = [n.via[i - 1]!, n.via[i]!];
      if (known.has(from) && known.has(to)) edges.set(`${from}>${to}`, { from, to });
    }
  }
  return {
    nodes: placed,
    edges: [...edges.values()],
    width:
      PAD * 2 +
      (depths.length === 0
        ? 0
        : (Math.max(...depths) + 1) * NODE_W + Math.max(...depths) * COL_GAP),
    height: PAD * 2 + Math.max(1, tallest) * NODE_H + Math.max(0, tallest - 1) * ROW_GAP,
  };
}
