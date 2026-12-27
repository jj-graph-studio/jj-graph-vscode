export interface GraphInputRow {
  id: string;
  parents: string[];
  current?: boolean | string;
}

export interface GraphEdge {
  from: number;
  to: number;
  color: number;
  part: 'top' | 'bottom';
}

export type LaneRow<T extends GraphInputRow = GraphInputRow> = T & {
  lane: number;
  color: number;
  edges: GraphEdge[];
  width: number;
  hiddenParents: number;
};

export interface GraphPath {
  d: string;
  color: number;
  workingCopy: boolean;
  curved: boolean;
}

export const PALETTE = [
  '#0085d9',
  '#d9008f',
  '#00d90a',
  '#d98500',
  '#a300d9',
  '#ff0000',
  '#00d9cc',
  '#e138e8',
  '#85d900',
  '#dc5b23',
  '#6f24d6',
  '#ffcc00',
] as const;

// High-contrast foreground paired with each PALETTE entry (WCAG AA compliant).
export const PALETTE_TEXT = [
  '#ffffff', // #0085d9
  '#ffffff', // #d9008f
  '#101010', // #00d90a
  '#101010', // #d98500
  '#ffffff', // #a300d9
  '#ffffff', // #ff0000
  '#101010', // #00d9cc
  '#101010', // #e138e8
  '#101010', // #85d900
  '#ffffff', // #dc5b23
  '#ffffff', // #6f24d6
  '#101010', // #ffcc00
] as const;

export function paletteColor(index: number): string {
  return PALETTE[((index % PALETTE.length) + PALETTE.length) % PALETTE.length];
}

export function paletteTextColor(index: number): string {
  return PALETTE_TEXT[((index % PALETTE_TEXT.length) + PALETTE_TEXT.length) % PALETTE_TEXT.length];
}

export const workingCopyColor = 'var(--vscode-descriptionForeground,#808080)';

// Smooth S-curve control-point tension. Keeping this at 0.5 prevents parallel
// multi-lane shifts (e.g. 0->2 alongside 1->3) from pinching together or
// getting notched by 4px background casings.
export const CURVE_TENSION = 0.5;

export function lanes<T extends GraphInputRow>(rows: readonly T[]): LaneRow<T>[] {
  let active: Array<{ id: string; color: number }> = [];
  let nextColor = 0;
  const visible = new Set(rows.map((r) => r.id));

  return rows.map((r) => {
    let lane = active.findIndex((x) => x.id === r.id);
    const incoming = lane >= 0;
    if (!incoming) {
      lane = active.length;
      active.push({ id: r.id, color: nextColor++ });
    }
    const before = active.slice();
    const color = before[lane].color;
    const after = before.filter((_, i) => i !== lane);
    const parents = [...new Set(r.parents)].filter((id) => visible.has(id));
    let insertion = lane;
    for (const [i, id] of parents.entries()) {
      if (!after.some((x) => x.id === id)) {
        after.splice(insertion++, 0, { id, color: i === 0 ? color : nextColor++ });
      }
    }

    const edges: GraphEdge[] = [];
    for (const [i, x] of before.entries()) {
      if (i === lane) {
        if (incoming) {
          edges.push({ from: i, to: i, color, part: 'top' });
        }
        continue;
      }
      const j = after.findIndex((y) => y.id === x.id);
      edges.push(
        { from: i, to: i, color: x.color, part: 'top' },
        { from: i, to: j, color: x.color, part: 'bottom' },
      );
    }

    // The first-parent connector belongs to the source branch, even when its
    // parent already occupies another lane. Secondary merge legs use their own
    // parent track color. Never recolor a branch at its join.
    for (const [index, id] of parents.entries()) {
      const j = after.findIndex((x) => x.id === id);
      edges.push({
        from: lane,
        to: j,
        color: index === 0 ? color : after[j].color,
        part: 'bottom',
      });
    }

    active = after;
    return {
      ...r,
      lane,
      color,
      edges,
      width: Math.max(before.length, after.length),
      hiddenParents: r.parents.filter((id) => !visible.has(id)).length,
    };
  });
}

export interface GraphPathRow {
  lane: number;
  current?: boolean | string;
  edges: readonly GraphEdge[];
}

// Keep straight vertical tracks and curved lane transitions in separate paths so
// vertical tracks never acquire a 4px background casing that notches crossing curves.
export function graphPaths(
  rows: readonly GraphPathRow[],
  x: (lane: number) => number,
  y: (rowIndex: number) => number,
): GraphPath[] {
  const paths: GraphPath[] = [];
  const ends = new Map<string, GraphPath>();

  for (let i = 0; i < rows.length - 1; i++) {
    const row = rows[i];
    const y1 = y(i);
    const y2 = y(i + 1);
    const dy = y2 - y1;

    for (const edge of row.edges) {
      if (edge.part !== 'bottom') continue;
      const x1 = x(edge.from);
      const x2 = x(edge.to);
      const curved = x1 !== x2;
      const workingCopy = Boolean(row.current && edge.from === row.lane);
      const track = workingCopy ? 'working-copy' : String(edge.color);
      const kind = curved ? 'c' : 's';

      // Keep the bend within one ordinary row, even when an expanded commit
      // detail panel separates two node centers. A rightward fork bends near
      // its source; a leftward join bends near its target.
      let command = ` L${x2} ${y2}`;
      if (curved) {
        const bend = Math.min(dy, 22);
        const startY = x2 > x1 ? y1 : y2 - bend;
        const endY = startY + bend;
        command =
          (startY > y1 ? ` L${x1} ${startY}` : '') +
          ` C${x1} ${startY + bend * CURVE_TENSION} ${x2} ${endY - bend * CURVE_TENSION} ${x2} ${endY}` +
          (endY < y2 ? ` L${x2} ${y2}` : '');
      }

      const startKey = `${track}:${kind}:${x1}:${y1}`;
      const endKey = `${track}:${kind}:${x2}:${y2}`;
      let path = ends.get(startKey);
      if (path) {
        ends.delete(startKey);
        path.d += command;
      } else {
        path = { d: `M${x1} ${y1}${command}`, color: edge.color, workingCopy, curved };
        paths.push(path);
      }
      if (!ends.has(endKey)) {
        ends.set(endKey, path);
      }
    }
  }

  return paths;
}

export function connectedDag(
  rows: readonly Pick<GraphInputRow, 'id' | 'parents'>[],
  ids: readonly string[],
): boolean {
  const selected = new Set(ids);
  const byId = new Map(rows.map((r) => [r.id, r]));
  if (!ids.length || selected.size !== ids.length || ids.some((id) => !byId.has(id) || /^0+$/.test(id))) {
    return false;
  }

  // Connectivity is undirected, along real parent edges within the selection.
  const links = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const id of ids) {
    for (const p of byId.get(id)!.parents) {
      if (selected.has(p)) {
        links.get(id)!.push(p);
        links.get(p)!.push(id);
      }
    }
  }

  const seen = new Set<string>();
  const queue = [ids[0]];
  while (queue.length) {
    const id = queue.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const p of links.get(id)!) {
      if (!seen.has(p)) queue.push(p);
    }
  }
  if (seen.size !== ids.length) return false;

  // An omitted ancestor path connecting two selected commits is a gap.
  const pending = ids.flatMap((id) => byId.get(id)!.parents.filter((p) => !selected.has(p)));
  const visited = new Set<string>();
  while (pending.length) {
    const id = pending.pop()!;
    if (selected.has(id)) return false;
    if (visited.has(id)) continue;
    visited.add(id);
    for (const p of byId.get(id)?.parents ?? []) {
      pending.push(p);
    }
  }
  return true;
}

// O(N) descendant lookup using a parent->children adjacency list.
export function visibleDescendants(
  rows: readonly Pick<GraphInputRow, 'id' | 'parents'>[],
  rootId: string,
): Set<string> {
  const children = new Map<string, string[]>();
  for (const r of rows) {
    for (const p of r.parents) {
      let list = children.get(p);
      if (!list) {
        list = [];
        children.set(p, list);
      }
      list.push(r.id);
    }
  }
  const result = new Set<string>([rootId]);
  const stack = [rootId];
  while (stack.length) {
    const id = stack.pop()!;
    for (const child of children.get(id) ?? []) {
      if (!result.has(child)) {
        result.add(child);
        stack.push(child);
      }
    }
  }
  return result;
}

// File History and operation sources share one subtle, theme-aware gold palette.
export const graphHighlightCss =
  ':root{--jj-graph-highlight:rgba(214,168,50,.12);--jj-graph-highlight-active:rgba(214,168,50,.25);--jj-graph-highlight-label:#d6a832}body.vscode-light,body.vscode-high-contrast-light{--jj-graph-highlight:rgba(170,121,0,.10);--jj-graph-highlight-active:rgba(170,121,0,.20);--jj-graph-highlight-label:#996900}';
export const fileHistoryCss =
  ':root{--jj-file-history-fill:var(--jj-graph-highlight);--jj-file-history-active:var(--jj-graph-highlight-active);--jj-file-history-accent:var(--jj-graph-highlight-label)}';
