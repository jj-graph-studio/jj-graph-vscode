import {
  type GraphPath,
  type GraphPathRow,
  graphPaths,
  paletteColor,
  workingCopyColor,
} from '../shared/graph';

export function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number>,
): SVGElementTagNameMap[K] {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

export function branchIconSvg(size = 16): SVGSVGElement {
  const icon = svgEl('svg', { viewBox: '0 0 16 16', 'aria-hidden': 'true' });
  if (size !== 16) {
    icon.setAttribute('width', String(size));
    icon.setAttribute('height', String(size));
  }
  icon.append(
    svgEl('path', {
      d: 'M4 5.5V10.5 M4 9C4 6 12 9 12 5.5',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': 1.5,
      'stroke-linecap': 'round',
    }),
  );
  for (const [cx, cy] of [
    [4, 3.5],
    [4, 12.5],
    [12, 3.5],
  ]) {
    icon.append(
      svgEl('circle', {
        cx,
        cy,
        r: 2,
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': 1.4,
      }),
    );
  }
  return icon;
}

export interface RenderableNode extends GraphPathRow {
  id: string;
  color: number;
  conflict: boolean;
  resolvedConflict: boolean;
  hiddenParents: number;
}

export interface RenderGraphOptions {
  layer: SVGSVGElement;
  rows: readonly RenderableNode[];
  x: (lane: number) => number;
  y: (rowIndex: number) => number;
  backgroundVar: string;
  previewIds?: ReadonlySet<string>;
}

export function renderGraphSvg({
  layer,
  rows,
  x,
  y,
  backgroundVar,
  previewIds,
}: RenderGraphOptions): void {
  layer.replaceChildren();
  if (!rows.length) return;

  const paths = graphPaths(rows, x, y);
  const pathColor = (p: GraphPath) => (p.workingCopy ? workingCopyColor : paletteColor(p.color));
  const stroke = (p: GraphPath, color: string, width: number) =>
    svgEl('path', {
      d: p.d,
      stroke: color,
      'stroke-width': width,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      fill: 'none',
    });

  // Layer 1: Straight vertical tracks without background casing so they never
  // notch crossing curves.
  for (const p of paths) {
    if (!p.curved) layer.append(stroke(p, pathColor(p), 2));
  }
  // Layer 2: Cross-lane curved transitions with a 4px background casing.
  for (const p of paths) {
    if (p.curved) {
      layer.append(stroke(p, backgroundVar, 4));
      layer.append(stroke(p, pathColor(p), 2));
    }
  }

  // Layer 3: Nodes and hidden-parent stubs.
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const cx = x(r.lane);
    const cy = y(i);
    const inPreview = previewIds?.has(r.id) ?? false;
    const color = inPreview ? '#f48771' : paletteColor(r.color);

    if (r.hiddenParents) {
      layer.append(
        svgEl('path', {
          d: `M${cx} ${cy} v9`,
          stroke: r.current && !inPreview ? workingCopyColor : color,
          'stroke-dasharray': '2 2',
          fill: 'none',
        }),
      );
    }

    if (r.conflict) {
      const d = `M${cx - 3.5} ${cy - 3.5} L${cx + 3.5} ${cy + 3.5} M${cx + 3.5} ${cy - 3.5} L${cx - 3.5} ${cy + 3.5}`;
      layer.append(svgEl('circle', { cx, cy, r: 5, fill: backgroundVar, stroke: 'none' }));
      layer.append(
        svgEl('path', {
          d,
          fill: 'none',
          stroke: 'var(--vscode-gitDecoration-conflictingResourceForeground,#f85149)',
          'stroke-width': 2,
          'stroke-linecap': 'round',
        }),
      );
    } else {
      const nodeColor = !inPreview && r.resolvedConflict ? '#3fb950' : color;
      if (r.current) {
        layer.append(svgEl('circle', { cx, cy, r: 7, fill: backgroundVar }));
        const mark = svgEl('text', {
          x: cx,
          y: cy,
          'text-anchor': 'middle',
          'dominant-baseline': 'central',
          'font-size': 15,
          'font-weight': 800,
          fill: r.resolvedConflict || inPreview ? nodeColor : workingCopyColor,
        });
        mark.textContent = '@';
        layer.append(mark);
      } else {
        layer.append(svgEl('circle', { cx, cy, r: 3.5, fill: nodeColor, stroke: nodeColor, 'stroke-width': 2 }));
      }
    }
  }
}
