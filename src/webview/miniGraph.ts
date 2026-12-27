import { paletteColor, paletteTextColor, visibleDescendants } from '../shared/graph';
import type {
  HistoryModeView,
  HostToMiniMessage,
  MiniGraphRow,
  MiniToHostMessage,
  TargetAction,
} from '../shared/messages';
import { renderGraphSvg, svgEl } from './svgGraph';

declare function acquireVsCodeApi(): { postMessage(m: MiniToHostMessage): void };

const api = acquireVsCodeApi();
const list = document.getElementById('list') as HTMLElement;
const layer = document.getElementById('graph') as unknown as SVGSVGElement;
const canvas = document.getElementById('canvas') as HTMLElement;
const message = document.getElementById('message') as HTMLElement;
const bar = document.getElementById('mode') as HTMLElement;
const historyBar = document.getElementById('fileHistory') as HTMLElement;
const loadMoreBtn = document.getElementById('loadMore') as HTMLButtonElement;

const rowHeight = 22;
const laneWidth = 14;
const laneInset = 18;
const graphGutter = 22;

let folder: string | null = null;
let dataRows: MiniGraphRow[] = [];
let rowsById = new Map<string, MiniGraphRow>();
let selected = new Set<string>();
let anchor: string | null = null;
let pick: { ids: string[]; action: TargetAction } | null = null;
let working = false;
let highlight: { ids: string[]; target?: string; abandon?: boolean } | null = null;
let drag: {
  id: string;
  x: number;
  y: number;
  pointer: number;
  ids: string[];
  affected?: Set<string>;
  target?: string | null;
} | null = null;
let ignoreClick = 0;
let merge = false;
let historyState: HistoryModeView | null = null;
let historyKey = '';

function render(data: MiniGraphRow[]) {
  dataRows = data;
  rowsById = new Map(data.map((r) => [r.id, r]));
  selected = new Set([...selected].filter((id) => rowsById.has(id)));
  list.replaceChildren();

  const width = Math.max(1, ...data.map((r) => r.width)) * laneWidth + graphGutter;
  const x = (i: number) => i * laneWidth + laneInset;
  const y = (i: number) => i * rowHeight + rowHeight / 2;
  canvas.style.setProperty('--graph-width', `${width}px`);
  layer.setAttribute('width', String(width));
  layer.setAttribute('height', String(data.length * rowHeight));

  renderGraphSvg({
    layer,
    rows: data,
    x,
    y,
    backgroundVar: 'var(--vscode-sideBar-background)',
  });

  data.forEach((r) => {
    const c = paletteColor(r.color);
    const fg = paletteTextColor(r.color);
    const row = document.createElement('div');
    row.className = 'row' + (r.current ? ' current' : '');
    row.setAttribute('role', 'listitem');
    row.dataset.id = r.id;
    row.classList.toggle('history-miss', historyState?.kind === 'file' && !r.historyHit);
    row.classList.toggle('history-hit', !!r.historyHit);
    row.tabIndex = 0;

    const desc = document.createElement('span');
    desc.className = 'description';
    desc.textContent = (r.current && r.conflict ? '@ ' : '') + (r.description || '');
    row.append(desc);

    const refs = document.createElement('span');
    refs.className = 'refs';
    const locals = new Set(r.bookmarks || []);
    const remoteRefs = new Map<string, string[]>();
    for (const ref of r.remotes || []) {
      const at = ref.lastIndexOf('@');
      if (at < 1) continue;
      const name = ref.slice(0, at);
      const remote = ref.slice(at + 1);
      if (!remoteRefs.has(name)) remoteRefs.set(name, []);
      remoteRefs.get(name)!.push(remote);
    }

    const appendBadge = (name: string, remotes: string[], local: boolean) => {
      const b = document.createElement('span');
      b.className = 'ref' + (local ? '' : ' remote');
      if (local) {
        b.style.setProperty('--ref-color', c);
        b.style.setProperty('--ref-fg', fg);
      }
      const icon = svgEl('svg', {
        viewBox: '0 0 16 16',
        width: 12,
        height: 12,
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': 1.4,
        'aria-hidden': 'true',
      });
      icon.append(svgEl('path', { d: 'M4 5v6 M12 5v1c0 3-8 2-8 5' }));
      for (const [cx, cy] of [
        [4, 3.5],
        [4, 12.5],
        [12, 3.5],
      ]) {
        icon.append(svgEl('circle', { cx, cy, r: 1.6 }));
      }
      b.append(icon);
      const text = document.createElement('span');
      text.textContent = local ? name : `${remotes[0]}/${name}`;
      b.append(text);
      b.title = local ? [name, ...remotes.map((rem) => `${name}@${rem}`)].join(', ') : `${remotes[0]}/${name}`;
      refs.append(b);
    };

    for (const name of locals) appendBadge(name, remoteRefs.get(name) || [], true);
    for (const [name, remotes] of remoteRefs) {
      if (!locals.has(name)) {
        for (const remote of remotes) appendBadge(name, [remote], false);
      }
    }
    row.append(refs);

    if (!historyState && !/^0+$/.test(r.id)) {
      const btn = document.createElement('button');
      btn.className = 'row-diff';
      btn.title = 'Open Changes';
      btn.setAttribute('aria-label', 'Open Changes');
      const icon = svgEl('svg', {
        viewBox: '0 0 16 16',
        width: 16,
        height: 16,
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': 1.2,
        'stroke-linejoin': 'round',
        'stroke-linecap': 'round',
        'aria-hidden': 'true',
      });
      icon.append(svgEl('path', { d: 'M3 1.5h6l4 4v9H3z M9 1.5v4h4 M6 8h4 M6 11h4' }));
      btn.append(icon);
      btn.addEventListener('pointerdown', (e) => e.stopPropagation());
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!working && !pick && !merge && !drag?.affected) send('openDiff', null, [r.id]);
      });
      btn.addEventListener('dblclick', (e) => e.stopPropagation());
      row.append(btn);
    }

    row.title = [
      r.description,
      r.current ? 'Working copy' : '',
      r.conflict ? 'Unresolved conflicts' : r.resolvedConflict ? 'Conflict resolved' : '',
    ]
      .filter(Boolean)
      .join('\n');
    row.setAttribute('aria-label', row.title || 'Empty description');
    list.append(row);
  });

  paint();
}

function paint() {
  const selectedArray = [...selected];
  const selectedIdsJson = JSON.stringify(selectedArray);
  const selectedMutable = !selectedArray.some((i) => /^0+$/.test(i));
  const highlightSet = highlight ? new Set(highlight.ids) : null;
  const pickSet = pick ? new Set(pick.ids) : null;

  for (const child of list.children) {
    const row = child as HTMLElement;
    const id = row.dataset.id!;
    const inSelected = selected.has(id);
    row.classList.toggle('selected', inSelected);
    const idsLength = inSelected ? selectedArray.length : 1;
    const idsJson = inSelected ? selectedIdsJson : JSON.stringify([id]);
    const mutable = inSelected ? selectedMutable : !/^0+$/.test(id);
    const dataRow = rowsById.get(id);

    row.dataset.vscodeContext = JSON.stringify({
      webviewSection:
        working || pick || merge || drag?.affected
          ? 'jjMiniBusy'
          : historyState?.kind === 'file'
            ? 'jjMiniFileHistory'
            : historyState?.kind === 'evolution'
              ? 'jjMiniEvolution'
              : 'jjMiniCommit',
      jjHistoryHit: !!dataRow?.historyHit,
      jjEvolutionOld: historyState?.kind === 'evolution' && id !== historyState.id,
      preventDefaultContextMenuItems: true,
      jjMiniFolder: folder,
      jjMiniClicked: id,
      jjMiniIds: idsJson,
      jjMiniSingle: idsLength === 1,
      jjMiniPair: idsLength === 2,
      jjMiniMutableSelection: mutable,
    });
    row.classList.toggle('source', !!highlightSet?.has(id) || !!pickSet?.has(id) || !!drag?.affected?.has(id));
    row.classList.toggle('target', id === (drag?.target || highlight?.target));
    row.classList.toggle('abandon', !!highlight?.abandon && !!highlightSet?.has(id));
  }

  list.classList.toggle('operation-active', !!(pick || merge || drag?.affected || working));
  bar.hidden = !pick && !merge && !drag?.affected && !working;
  document.getElementById('modeText')!.textContent = pick
    ? pick.action === 'squash'
      ? 'Squash into…'
      : 'Rebase onto…'
    : merge
      ? `Select merge parents (${selected.size})`
      : drag?.affected
        ? 'Drop onto destination'
        : working
          ? 'Working…'
          : '';
  const mergeApply = document.getElementById('mergeApply') as HTMLButtonElement;
  mergeApply.hidden = !merge;
  mergeApply.disabled = selected.size < 2;
  (document.getElementById('cancel') as HTMLButtonElement).hidden = !pick && !merge;
}

function send(type: string, action: string | null, ids = [...selected], extra: Record<string, unknown> = {}) {
  if (working) return;
  working = true;
  paint();
  api.postMessage({ type, action, ids, folder, ...extra } as unknown as MiniToHostMessage);
}

function select(id: string, e: { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean }) {
  if (e.shiftKey && anchor) {
    const a = dataRows.findIndex((r) => r.id === anchor);
    const b = dataRows.findIndex((r) => r.id === id);
    if (a >= 0 && b >= 0) {
      selected = new Set(dataRows.slice(Math.min(a, b), Math.max(a, b) + 1).map((r) => r.id));
    }
  } else if (e.ctrlKey || e.metaKey || merge) {
    if (selected.has(id)) selected.delete(id);
    else selected.add(id);
    anchor = id;
  } else {
    selected = new Set([id]);
    anchor = id;
  }
  paint();
}

function rowAt(e: Event): string | undefined {
  return (e.target as HTMLElement | null)?.closest<HTMLElement>('.row')?.dataset.id;
}

list.addEventListener('click', (e) => {
  if (Date.now() < ignoreClick) return;
  const id = rowAt(e);
  if (!id) return;
  if (pick) {
    if (!pick.ids.includes(id) && !(pick.action === 'squash' && /^0+$/.test(id))) {
      highlight = { ids: pick.ids, target: id };
      pick = null;
      paint();
      api.postMessage({ type: 'target', id });
    }
    return;
  }
  if (historyState) {
    if (
      !working &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.shiftKey &&
      (historyState.kind === 'evolution' || rowsById.get(id)?.historyHit)
    ) {
      select(id, {});
      send('historyDiff', null, [id]);
    }
    return;
  }
  if (!working) select(id, e);
});

list.addEventListener('dblclick', (e) => {
  const id = rowAt(e);
  if (
    !historyState &&
    id &&
    !/^0+$/.test(id) &&
    !(e.target as HTMLElement | null)?.closest('.row-diff') &&
    !e.ctrlKey &&
    !e.metaKey &&
    !e.shiftKey &&
    !pick &&
    !merge &&
    !working &&
    Date.now() >= ignoreClick
  ) {
    send('action', 'edit', [id]);
  }
});

// Native VS Code menu reads the row's context before dispatching a command.
list.addEventListener('contextmenu', (e) => {
  const id = rowAt(e);
  if (!id || working || pick || merge) return;
  if (!selected.has(id)) select(id, {});
});

list.addEventListener('pointerdown', (e) => {
  const id = rowAt(e);
  if (historyState || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || !id || /^0+$/.test(id) || working || pick || merge) {
    return;
  }
  drag = { id, x: e.clientX, y: e.clientY, pointer: e.pointerId, ids: selected.has(id) ? [...selected] : [id] };
});

function clearDrag() {
  if (drag?.affected) ignoreClick = Date.now() + 300;
  drag = null;
  paint();
}

document.addEventListener(
  'pointermove',
  (e) => {
    if (!drag || drag.pointer !== e.pointerId) return;
    if (!(e.buttons & 1)) {
      clearDrag();
      return;
    }
    if (!drag.affected) {
      if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 6) return;
      if (drag.ids.some((id) => /^0+$/.test(id))) {
        clearDrag();
        return;
      }
      drag.affected = drag.ids.length === 1 ? visibleDescendants(dataRows, drag.id) : new Set(drag.ids);
      selected = new Set(drag.ids);
      try {
        list.setPointerCapture(e.pointerId);
      } catch {
        // Ignore capture failure.
      }
    }
    e.preventDefault();
    const id = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>('.row')?.dataset.id;
    drag.target = id && !drag.affected.has(id) ? id : null;
    paint();
  },
  true,
);

document.addEventListener(
  'pointerup',
  (e) => {
    if (!drag || drag.pointer !== e.pointerId) return;
    const d = drag;
    clearDrag();
    if (d.affected && d.target) {
      e.preventDefault();
      highlight = { ids: [...d.affected], target: d.target };
      send('dragRebase', null, d.ids, { target: d.target });
    }
  },
  true,
);
document.addEventListener('pointercancel', clearDrag);
window.addEventListener('blur', clearDrag);

document.getElementById('cancel')!.onclick = () => {
  if (pick) {
    pick = null;
    api.postMessage({ type: 'cancel' });
  }
  merge = false;
  paint();
};
document.getElementById('mergeApply')!.onclick = () => {
  merge = false;
  send('batch', 'merge');
};
loadMoreBtn.onclick = () => {
  if (!working) api.postMessage({ type: 'loadMore' });
};

function titleAction(action: 'undo' | 'redo' | 'merge' | 'fetch' | 'refresh') {
  if (historyState && action !== 'refresh') return;
  if (action === 'refresh') {
    api.postMessage({ type: 'refresh' });
    return;
  }
  if (working) return;
  if (action === 'fetch') {
    if (!pick && !merge && !drag) send('fetch', null, []);
    return;
  }
  if (action === 'merge') {
    merge = !merge;
    selected.clear();
    paint();
  } else if (action === 'undo' || action === 'redo') {
    send('history', action, []);
  }
}

function historyNavigate(step: number) {
  if (working || !historyState) return;
  const hits = dataRows.filter((r) => historyState!.kind === 'evolution' || r.historyHit);
  const index = hits.findIndex((r) => selected.has(r.id));
  const next = hits[index < 0 ? (step > 0 ? 0 : hits.length - 1) : index + step];
  if (!next) return;
  select(next.id, {});
  list.querySelector(`[data-id="${next.id}"]`)?.scrollIntoView({ block: 'nearest' });
  send('historyDiff', null, [next.id]);
}

document.getElementById('historyPrev')!.onclick = () => historyNavigate(-1);
document.getElementById('historyNext')!.onclick = () => historyNavigate(1);
document.getElementById('historyExit')!.onclick = () => {
  if (!working) api.postMessage({ type: 'historyExit' });
};
document.getElementById('historyMore')!.onclick = () => {
  if (!working) api.postMessage({ type: 'historyMore' });
};

document.addEventListener('keydown', (e) => {
  if (historyState) {
    if (e.key === 'Escape' && !working) {
      api.postMessage({ type: 'historyExit' });
      return;
    }
    if (e.key === 'Enter' && rowAt(e) && !working) {
      e.preventDefault();
      (e.target as HTMLElement).click();
    }
    return;
  }
  if (e.key === 'Escape') {
    clearDrag();
    if (pick) {
      pick = null;
      api.postMessage({ type: 'cancel' });
    }
    merge = false;
    paint();
  } else if (e.key === 'Enter' && !merge && rowAt(e) && !(e.target as HTMLElement | null)?.closest('.row-diff')) {
    const id = rowAt(e)!;
    if (pick) (e.target as HTMLElement).click();
    else if (!working && !/^0+$/.test(id)) {
      e.preventDefault();
      send('action', 'edit', [id]);
    }
  }
});

window.addEventListener('message', ({ data: m }: MessageEvent<HostToMiniMessage>) => {
  if (m.type === 'titleAction') {
    titleAction(m.action);
    return;
  }
  if (m.type === 'nativeStart') {
    selected = new Set(m.ids);
    working = true;
    paint();
    return;
  }
  if (m.type === 'pickTarget') {
    pick = { ids: m.ids, action: m.action };
    paint();
    return;
  }
  if (m.type === 'highlight') {
    highlight = m;
    pick = null;
    paint();
    return;
  }
  if (m.type === 'done') {
    working = false;
    pick = null;
    highlight = null;
    merge = false;
    paint();
    return;
  }
  if (m.type === 'rows') {
    const nextKey = JSON.stringify([m.history?.kind, m.history?.path, m.history?.id]);
    if (nextKey !== historyKey) {
      historyKey = nextKey;
      selected.clear();
      anchor = null;
      document.scrollingElement!.scrollTop = 0;
    }
    historyState = m.history || null;
    historyBar.hidden = !historyState;
    loadMoreBtn.hidden = !!historyState || !m.truncated;
    if (historyState) {
      const nameEl = document.getElementById('historyName')!;
      nameEl.textContent =
        historyState.kind === 'file'
          ? `File History: ${historyState.path}`
          : `Evolution: ${(historyState.id || '').slice(0, 12)}`;
      nameEl.title = historyState.path || historyState.id || '';
      document.getElementById('historyCount')!.textContent =
        historyState.error ||
        (historyState.kind === 'file'
          ? `${historyState.shown} / ${historyState.total}${historyState.capped ? '+' : ''} changes · exact path`
          : `${historyState.total} versions`);
      (document.getElementById('historyMore') as HTMLButtonElement).hidden =
        historyState.kind !== 'file' ||
        historyState.shown >= historyState.total ||
        (historyState.limit ?? 0) >= 5000;
      document.getElementById('historyExit')!.title = historyState.canBack
        ? 'Back to File History'
        : 'Exit history mode';
    }
    if (folder !== m.folder) {
      folder = m.folder;
      selected.clear();
      anchor = null;
      document.scrollingElement!.scrollTop = 0;
    }
    if (drag) clearDrag();
    message.hidden = !!m.rows.length;
    message.textContent = m.rows.length ? '' : 'No revisions.';
    render(m.rows);
  } else if (m.type === 'empty') {
    historyState = null;
    historyBar.hidden = true;
    loadMoreBtn.hidden = true;
    folder = null;
    selected.clear();
    render([]);
    message.textContent = m.message;
    message.hidden = false;
  }
});

api.postMessage({ type: 'ready' });
