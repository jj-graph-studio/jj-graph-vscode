import {
  connectedDag,
  paletteColor,
  paletteTextColor,
  visibleDescendants,
} from '../shared/graph';
import type {
  BigGraphRow,
  BigToHostMessage,
  CommitDetails,
  HostToBigMessage,
  TargetAction,
  TargetConfirmPayload,
} from '../shared/messages';
import { initSettingsPanel, type VsCodeApi } from './settingsPanel';
import { branchIconSvg, renderGraphSvg } from './svgGraph';

declare function acquireVsCodeApi(): VsCodeApi<BigToHostMessage>;

const api = acquireVsCodeApi();
const panelKey = document.body.dataset.panelKey || '';
const rowsEl = document.getElementById('rows') as HTMLTableSectionElement;
const tableEl = rowsEl.closest('table') as HTMLTableElement;
const graphCol = document.getElementById('graphCol') as HTMLTableColElement;
const graphHeader = document.getElementById('graphHeader') as HTMLTableCellElement;
const errorEl = document.getElementById('error') as HTMLElement;
const revInput = document.getElementById('rev') as HTMLInputElement;
const countEl = document.getElementById('count') as HTMLElement;
const loadMoreBtn = document.getElementById('loadMore') as HTMLButtonElement;
const graphLayer = document.getElementById('graphLayer') as unknown as SVGSVGElement;
const scrollArea = graphLayer.parentElement as HTMLElement;

const laneWidth = 14;
const laneInset = 16;
const graphGutter = 22;
const minGraphWidth = 54;

let graphRows: BigGraphRow[] = [];
let rowsById = new Map<string, BigGraphRow>();
let truncated = false;
let graphWidth = minGraphWidth;
const previewIds = new Set<string>();
let squash: {
  id: string;
  ids: string[];
  affected?: string[];
  action: TargetAction;
  waiting: boolean;
  target?: string;
} | null = null;
let selectedIds = new Set<string>();
let anchorId: string | null = null;
let focusId: string | null = null;
let mergeMode: { ids: string[]; waiting: boolean } | null = null;
let dragState: { ids: string[]; affected: Set<string>; x: number; y: number } | null = null;

let detailId: string | null = null;
let detailData: (CommitDetails & { error?: undefined }) | { error: string } | null = null;
let detailToken = 0;

function commitRows(): HTMLTableRowElement[] {
  return ([...rowsEl.children] as HTMLTableRowElement[]).filter((tr) => !!tr.dataset.id);
}

const refresh = () => api.postMessage({ type: 'refresh', revset: revInput.value });

const settingsUI = initSettingsPanel(api, () => !squash && !mergeMode && !previewIds.size);

document.getElementById('fetch')!.onclick = () => {
  if (squash || mergeMode || previewIds.size || settingsUI.isOpen()) return;
  api.postMessage({ type: 'fetch' });
};
document.getElementById('undo')!.onclick = () => api.postMessage({ type: 'history', action: 'undo' });
document.getElementById('redo')!.onclick = () => api.postMessage({ type: 'history', action: 'redo' });
document.getElementById('refresh')!.onclick = refresh;
revInput.onkeydown = (e) => {
  if (e.key === 'Enter') refresh();
};
loadMoreBtn.onclick = () => api.postMessage({ type: 'loadMore' });

function applyGraphWidth(width: number) {
  graphWidth = width;
  tableEl.style.setProperty('--graph-width', `${width}px`);
  graphCol.style.width = `${width}px`;
  graphHeader.style.width = `${width}px`;
  graphHeader.style.minWidth = `${width}px`;
}

function closeDetails() {
  detailId = null;
  detailData = null;
  detailToken++;
  rowsEl.querySelector('.commit-detail')?.remove();
  for (const tr of commitRows()) tr.classList.remove('details-open');
  drawGraph();
}

function showDetails() {
  rowsEl.querySelector('.commit-detail')?.remove();
  for (const tr of commitRows()) tr.classList.toggle('details-open', tr.dataset.id === detailId);
  if (!detailId) return;
  const row = commitRows().find((tr) => tr.dataset.id === detailId);
  if (!row) {
    detailId = null;
    detailData = null;
    drawGraph();
    return;
  }

  const tr = document.createElement('tr');
  tr.className = 'commit-detail';
  const cell = tr.insertCell();
  cell.colSpan = 6;
  const panel = document.createElement('div');
  panel.className = 'detail-panel';
  panel.style.marginLeft = `${graphWidth}px`;
  cell.append(panel);

  const close = document.createElement('button');
  close.className = 'detail-close';
  close.textContent = '×';
  close.title = 'Close details';
  close.onclick = () => closeDetails();
  panel.append(close);

  const left = document.createElement('div');
  left.className = 'detail-meta';
  panel.append(left);

  const right = document.createElement('div');
  right.className = 'detail-files';
  panel.append(right);

  const d = detailData;
  if (!d) {
    left.textContent = 'Loading…';
  } else if ('error' in d && d.error) {
    left.textContent = d.error;
  } else {
    const details = d as CommitDetails;
    const addLine = (label: string, value: string) => {
      const line = document.createElement('div');
      const b = document.createElement('strong');
      b.textContent = `${label}: `;
      line.append(b, document.createTextNode(value || ''));
      left.append(line);
    };
    addLine('Commit', details.id);
    addLine('Change', details.change);
    addLine('Parents', details.parents.join(' '));
    addLine('Author', `${details.author} <${details.email}>`);
    addLine('Author Date', details.date);
    addLine('Committer', details.committer);
    addLine('Committer Date', details.committerDate);

    const desc = document.createElement('div');
    desc.className = 'detail-description';
    desc.textContent = details.description;
    left.append(desc);

    const summary = document.createElement('div');
    summary.textContent = `${details.files.length} files changed`;
    right.append(summary);

    details.files.forEach((f, i) => {
      const b = document.createElement('button');
      b.className = 'detail-file';
      b.title = f.after || f.before;
      b.append(document.createTextNode(`${f.status}  ${f.after || f.before}`));
      if (typeof f.added === 'number' && Number.isFinite(f.added)) {
        const add = document.createElement('span');
        add.className = 'jj-add';
        add.textContent = `  +${f.added}`;
        const del = document.createElement('span');
        del.className = 'jj-remove';
        del.textContent = ` −${f.removed ?? 0}`;
        b.append(add, del);
      }
      b.onclick = () => api.postMessage({ type: 'detailFile', id: detailId!, index: i });
      right.append(b);
    });
  }

  row.after(tr);
  drawGraph();
}

function toggleDetails(id: string) {
  if (detailId === id) {
    closeDetails();
    return;
  }
  detailId = id;
  detailData = null;
  showDetails();
  api.postMessage({ type: 'commitDetails', id, token: ++detailToken });
}

function drawGraph() {
  const data = graphRows;
  const trs = commitRows();
  if (!data.length || trs.length !== data.length) {
    graphLayer.replaceChildren();
    graphLayer.setAttribute('height', '0');
    return;
  }
  const origin = scrollArea.getBoundingClientRect();
  const first = trs[0].cells[0].getBoundingClientRect();
  const top = first.top - origin.top + scrollArea.scrollTop;
  const left = first.left - origin.left + scrollArea.scrollLeft;
  const yCoords = trs.map((tr) => {
    const rect = tr.getBoundingClientRect();
    return rect.top - origin.top + scrollArea.scrollTop - top + rect.height / 2;
  });
  const last = trs[trs.length - 1].getBoundingClientRect();
  const height = last.bottom - origin.top + scrollArea.scrollTop - top;
  const x = (i: number) => i * laneWidth + laneInset;

  graphLayer.style.top = `${top}px`;
  graphLayer.style.left = `${left}px`;
  graphLayer.setAttribute('width', String(graphWidth));
  graphLayer.setAttribute('height', String(height));

  renderGraphSvg({
    layer: graphLayer,
    rows: data,
    x,
    y: (i) => yCoords[i],
    backgroundVar: 'var(--vscode-editor-background)',
    previewIds,
  });
}

function updateNativeContext() {
  const blocked = !!(previewIds.size || squash || mergeMode || settingsUI.isOpen() || dragState);
  // Precompute connectedDag once for the shared multi-selection instead of per row (O(N) vs O(N*S)).
  const selectedArray = [...selectedIds];
  const selectedIdsJson = JSON.stringify(selectedArray);
  const selectedCanDuplicate = selectedArray.length <= 1 || connectedDag(graphRows, selectedArray);

  for (const tr of commitRows()) {
    const id = tr.dataset.id!;
    const inSelection = selectedIds.has(id);
    const idsLength = inSelection ? selectedArray.length : 1;
    const idsJson = inSelection ? selectedIdsJson : JSON.stringify([id]);
    const canDuplicate = inSelection ? selectedCanDuplicate : true;
    const common = {
      preventDefaultContextMenuItems: true,
      jjBigPanel: panelKey,
      jjBigClicked: id,
      jjBigIds: idsJson,
      jjBigSingle: idsLength === 1,
      jjBigPair: idsLength === 2,
      jjBigCanDuplicate: canDuplicate,
    };
    tr.dataset.vscodeContext = JSON.stringify({
      ...common,
      webviewSection: blocked ? 'jjBigBusy' : 'jjBigCommit',
    });
    for (const b of tr.querySelectorAll<HTMLElement>('[data-jj-bookmark]')) {
      b.dataset.vscodeContext = JSON.stringify({
        ...common,
        jjBigIds: JSON.stringify([id]),
        webviewSection: blocked ? 'jjBigBusy' : 'jjBigBookmark',
        jjBigBookmark: b.dataset.jjBookmark,
        jjBigRemote: !!b.dataset.jjRemote,
        jjBigRemoteName: b.dataset.jjRemote || '',
      });
    }
  }
}

function paintSelection() {
  selectedIds = new Set([...selectedIds].filter((id) => rowsById.has(id)));
  if (anchorId && !rowsById.has(anchorId)) anchorId = null;
  if (focusId && !rowsById.has(focusId)) focusId = null;
  if (!focusId) focusId = selectedIds.values().next().value || graphRows[0]?.id || null;
  for (const tr of commitRows()) {
    const selected = selectedIds.has(tr.dataset.id!);
    tr.classList.toggle('selected', selected);
    tr.setAttribute('aria-selected', String(selected));
    tr.tabIndex = tr.dataset.id === focusId ? 0 : -1;
  }
  updateNativeContext();
  countEl.textContent =
    selectedIds.size > 1
      ? `${selectedIds.size} selected`
      : `${graphRows.length}${truncated ? '+' : ''} revisions`;
}

function focusRow(id: string) {
  const tr = commitRows().find((row) => row.dataset.id === id);
  if (tr) {
    tr.focus({ preventScroll: true });
    tr.scrollIntoView({ block: 'nearest' });
  }
}

function selectRow(id: string, event: { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean } = {}) {
  const toggle = !!(event.ctrlKey || event.metaKey);
  if (event.shiftKey) {
    const start = graphRows.findIndex((r) => r.id === (anchorId || focusId || id));
    const end = graphRows.findIndex((r) => r.id === id);
    if (start >= 0 && end >= 0) {
      const range = graphRows.slice(Math.min(start, end), Math.max(start, end) + 1).map((r) => r.id);
      selectedIds = new Set(toggle ? [...selectedIds, ...range] : range);
    } else {
      selectedIds = new Set([id]);
      anchorId = id;
    }
    if (!anchorId) anchorId = graphRows[start]?.id || id;
  } else if (toggle) {
    if (selectedIds.has(id)) selectedIds.delete(id);
    else selectedIds.add(id);
    anchorId = id;
  } else {
    selectedIds = new Set([id]);
    anchorId = id;
  }
  focusId = id;
  paintSelection();
  focusRow(id);
}

function openRowDiff(id: string) {
  if (squash || mergeMode || previewIds.size) return;
  if (detailId) closeDetails();
  selectedIds = new Set([id]);
  anchorId = id;
  focusId = id;
  paintSelection();
  api.postMessage({ type: 'openDiff', id });
}

function clearSelection() {
  selectedIds.clear();
  anchorId = null;
  paintSelection();
}

const observer = new ResizeObserver(drawGraph);
observer.observe(rowsEl);

function showMenu(event: { target?: EventTarget | null }, r: BigGraphRow) {
  // VS Code opens the native Webview context menu from a Window listener.
  // Never stop the event at a bookmark badge. Keep row selection unchanged
  // when right-clicking a local bookmark or its nested remote label.
  const target = event.target as HTMLElement | null | undefined;
  const bookmark = target?.closest?.('[data-jj-bookmark]');
  if (previewIds.size || squash || mergeMode || settingsUI.isOpen()) {
    updateNativeContext();
    return;
  }
  if (!bookmark && !selectedIds.has(r.id)) selectRow(r.id);
  updateNativeContext();
}

document.addEventListener('contextmenu', updateNativeContext, true);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !squash && !mergeMode && !previewIds.size && document.activeElement?.closest('tbody')) {
    e.preventDefault();
    clearSelection();
  }
});

// Abandon dialog
const abandonDialog = document.getElementById('abandonDialog') as HTMLElement;
const abandonMessage = document.getElementById('abandonMessage') as HTMLElement;

function applyPreview(): number {
  let visible = 0;
  for (const tr of commitRows()) {
    const hit = previewIds.has(tr.dataset.id!);
    tr.classList.toggle('abandon-preview', hit);
    if (hit) visible++;
  }
  drawGraph();
  return visible;
}

function clearPreview() {
  previewIds.clear();
  abandonDialog.hidden = true;
  applyPreview();
}

function answerAbandon(confirm: boolean) {
  abandonDialog.hidden = true;
  api.postMessage({ type: 'abandonConfirm', confirm });
  if (!confirm) clearPreview();
}

document.getElementById('cancelAbandon')!.onclick = () => answerAbandon(false);
document.getElementById('confirmAbandon')!.onclick = () => answerAbandon(true);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !abandonDialog.hidden) {
    e.preventDefault();
    answerAbandon(false);
  }
});

// Squash / rebase dialogs
const squashBar = document.getElementById('squashBar') as HTMLElement;
const squashHint = document.getElementById('squashHint') as HTMLElement;
const cancelSquash = document.getElementById('cancelSquash') as HTMLButtonElement;
const squashDialog = document.getElementById('squashDialog') as HTMLElement;
const dismissSquash = document.getElementById('dismissSquash') as HTMLButtonElement;
const confirmSquashButton = document.getElementById('confirmSquash') as HTMLButtonElement;

function answerSquash(confirm: boolean) {
  if (squashDialog.hidden) return;
  squashDialog.hidden = true;
  api.postMessage({ type: 'squashConfirm', confirm });
}

dismissSquash.onclick = () => answerSquash(false);
confirmSquashButton.onclick = () => answerSquash(true);
document.addEventListener('keydown', (e) => {
  if (squashDialog.hidden) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    answerSquash(false);
  } else if (e.key === 'Tab') {
    e.preventDefault();
    (document.activeElement === dismissSquash ? confirmSquashButton : dismissSquash).focus();
  }
});

function showSquashConfirm(m: TargetConfirmPayload) {
  const tree = m.action === 'rebaseTree';
  const rebase = tree || m.action === 'rebase';
  if (tree && squash && Array.isArray(m.descendants)) {
    squash.affected = m.descendants;
    paintSquash();
  }
  document.getElementById('squashTitle')!.textContent = tree
    ? 'Rebase with descendants'
    : rebase
      ? 'Rebase changes'
      : 'Squash changes';
  document.getElementById('squashNote')!.textContent = tree
    ? `Move this change and all its descendants onto the destination (${m.descendants?.length || 1} changes total).`
    : rebase
      ? 'Move the selected changes onto the destination.'
      : 'Merge changes and descriptions into the destination.';
  confirmSquashButton.textContent = rebase ? 'Rebase' : 'Squash';
  document.getElementById('squashFromDescription')!.textContent = m.sourceDescription || '(empty description)';
  document.getElementById('squashFromId')!.textContent = m.sourceLabel;
  document.getElementById('squashIntoDescription')!.textContent = m.targetDescription || '(empty description)';
  document.getElementById('squashIntoId')!.textContent = m.targetLabel;
  squashDialog.hidden = false;
  dismissSquash.focus();
}

function paintSquash() {
  rowsEl.classList.toggle('squash-mode', !!squash);
  const sourceSet = new Set(squash?.ids ?? []);
  const sources = squash ? squash.ids.map((id) => rowsById.get(id)).filter((r): r is BigGraphRow => !!r) : [];
  const source = sources[0];
  const affected = new Set(squash?.affected ?? squash?.ids ?? []);
  squashBar.hidden = !squash;
  cancelSquash.disabled = !!squash?.waiting;
  if (squash) {
    document.getElementById('targetModeTitle')!.textContent =
      squash.action === 'rebaseTree' ? 'Rebase with descendants' : squash.action === 'rebase' ? 'Rebase onto' : 'Squash into';
    squashHint.textContent = squash.waiting
      ? 'Confirm the selected destination'
      : `From ${sources.length > 1 ? `${sources.length} changes` : (source?.change || squash.id.slice(0, 12)) + (source?.description ? ` · ${source.description}` : '')} — Select destination · Esc to cancel`;
  }
  for (const tr of commitRows()) {
    const id = tr.dataset.id!;
    const isSource = affected.has(id);
    const role = sourceSet.has(id) ? 'Source' : '';
    tr.classList.toggle('squash-source', isSource);
    tr.classList.toggle('squash-target', !!squash && id === squash.target);
    tr.classList.toggle(
      'squash-disabled',
      !!squash && ((squash.action === 'squash' && /^0+$/.test(id)) || (squash.waiting && !isSource)),
    );
    tr.querySelector('.squash-role')?.remove();
    if (role) {
      const label = document.createElement('span');
      label.className = 'squash-role';
      label.textContent = role;
      tr.cells[1].append(label);
    }
  }
}

function cancelSquashMode() {
  if (!squash || squash.waiting) return;
  squash = null;
  paintSquash();
  api.postMessage({ type: 'squashCancel' });
}

cancelSquash.onclick = cancelSquashMode;
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && squash && !squash.waiting) {
    e.preventDefault();
    cancelSquashMode();
  }
});

// Merge mode
const mergeBar = document.getElementById('mergeBar') as HTMLElement;
const mergeHint = document.getElementById('mergeHint') as HTMLElement;
const mergeConfirm = document.getElementById('confirmMerge') as HTMLButtonElement;

function paintMerge() {
  mergeBar.hidden = !mergeMode;
  rowsEl.classList.toggle('merge-mode', !!mergeMode);
  if (mergeMode) {
    mergeHint.textContent = mergeMode.waiting
      ? 'Creating merge…'
      : `${mergeMode.ids.length} parents · Select in order · Esc to cancel`;
    mergeConfirm.disabled = mergeMode.waiting || mergeMode.ids.length < 2;
    (document.getElementById('cancelMerge') as HTMLButtonElement).disabled = mergeMode.waiting;
  }
  for (const tr of commitRows()) {
    const index = mergeMode ? mergeMode.ids.indexOf(tr.dataset.id!) : -1;
    tr.classList.toggle('merge-parent', index >= 0);
    tr.querySelector('.merge-order')?.remove();
    if (index >= 0) {
      const label = document.createElement('span');
      label.className = 'merge-order';
      label.textContent = `Parent ${index + 1}`;
      tr.cells[1].append(label);
    }
  }
}

function cancelMerge() {
  if (!mergeMode || mergeMode.waiting) return;
  mergeMode = null;
  paintMerge();
}

function toggleMerge(id: string) {
  if (!mergeMode || mergeMode.waiting || /^0+$/.test(id)) return;
  const i = mergeMode.ids.indexOf(id);
  if (i < 0) mergeMode.ids.push(id);
  else mergeMode.ids.splice(i, 1);
  paintMerge();
}

document.getElementById('merge')!.onclick = () => {
  if (squash || previewIds.size || settingsUI.isOpen()) return;
  if (mergeMode) {
    cancelMerge();
    return;
  }
  mergeMode = { ids: [], waiting: false };
  paintMerge();
};
document.getElementById('cancelMerge')!.onclick = cancelMerge;
mergeConfirm.onclick = () => {
  if (!mergeMode || mergeMode.waiting || mergeMode.ids.length < 2) return;
  mergeMode.waiting = true;
  paintMerge();
  api.postMessage({ type: 'merge', ids: [...mergeMode.ids] });
};
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && mergeMode) {
    e.preventDefault();
    cancelMerge();
  }
});

// Drag rebase
const dragHint = document.getElementById('dragHint') as HTMLElement;
let dragCandidate: {
  id: string;
  x: number;
  y: number;
  pointerId: number;
  element: HTMLTableRowElement;
  ids: string[];
} | null = null;
let suppressDragClickUntil = 0;
let dragFrame = 0;

function dragAllowed(): boolean {
  return !squash && !mergeMode && !previewIds.size && !settingsUI.isOpen() && squashDialog.hidden && abandonDialog.hidden;
}

function clearDrag() {
  const pointer = dragCandidate;
  dragCandidate = null;
  dragState = null;
  if (dragFrame) {
    cancelAnimationFrame(dragFrame);
    dragFrame = 0;
  }
  if (pointer?.element.hasPointerCapture?.(pointer.pointerId)) {
    pointer.element.releasePointerCapture(pointer.pointerId);
  }
  dragHint.hidden = true;
  rowsEl.classList.remove('drag-active');
  for (const tr of commitRows()) tr.classList.remove('drag-source', 'drag-target');
}

function paintDrag(target: string | null) {
  if (!dragState) return;
  for (const tr of commitRows()) {
    tr.classList.toggle('drag-source', dragState.affected.has(tr.dataset.id!));
    tr.classList.toggle('drag-target', target === tr.dataset.id);
  }
}

function canDragTo(id: string | undefined): boolean {
  return !!dragState && !!id && !dragState.affected.has(id) && rowsById.has(id);
}

function targetAt(x: number, y: number): string | null {
  const hit = document.elementFromPoint(x, y)?.closest<HTMLTableRowElement>('tr[data-id]');
  return hit && rowsEl.contains(hit) && canDragTo(hit.dataset.id) ? hit.dataset.id! : null;
}

function moveDragTarget() {
  if (!dragState) return;
  const { x, y } = dragState;
  const rect = scrollArea.getBoundingClientRect();
  let delta = 0;
  if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
    if (y < rect.top + 30) delta = -Math.ceil((rect.top + 30 - y) / 3);
    else if (y > rect.bottom - 30) delta = Math.ceil((y - (rect.bottom - 30)) / 3);
  }
  if (delta) scrollArea.scrollTop += delta;
  paintDrag(targetAt(x, y));
}

function dragTick() {
  if (!dragState) {
    dragFrame = 0;
    return;
  }
  moveDragTarget();
  dragFrame = requestAnimationFrame(dragTick);
}

function bindDrag(tr: HTMLTableRowElement, r: BigGraphRow) {
  tr.draggable = false;
  tr.addEventListener('pointerdown', (e) => {
    if (
      e.button !== 0 ||
      e.isPrimary === false ||
      e.ctrlKey ||
      e.metaKey ||
      e.shiftKey ||
      e.altKey ||
      !dragAllowed() ||
      /^0+$/.test(r.id)
    ) {
      return;
    }
    clearDrag();
    dragCandidate = {
      id: r.id,
      x: e.clientX,
      y: e.clientY,
      pointerId: e.pointerId,
      element: tr,
      ids: selectedIds.has(r.id) ? [...selectedIds] : [r.id],
    };
  });
}

document.addEventListener(
  'dragstart',
  (e) => {
    if (rowsEl.contains(e.target as Node)) e.preventDefault();
  },
  true,
);

document.addEventListener(
  'pointermove',
  (e) => {
    const candidate = dragCandidate;
    if (!candidate || candidate.pointerId !== e.pointerId) return;
    if ((e.buttons & 1) === 0 || !dragAllowed()) {
      clearDrag();
      return;
    }
    if (!dragState) {
      if (Math.hypot(e.clientX - candidate.x, e.clientY - candidate.y) < 6) return;
      const ids = candidate.ids;
      if (ids.some((id) => /^0+$/.test(id) || !rowsById.has(id))) {
        clearDrag();
        return;
      }
      if (!selectedIds.has(candidate.id)) {
        selectedIds = new Set(ids);
        anchorId = candidate.id;
        focusId = candidate.id;
        paintSelection();
      }
      const affected = ids.length === 1 ? visibleDescendants(graphRows, ids[0]) : new Set(ids);
      dragState = { ids, affected, x: e.clientX, y: e.clientY };
      try {
        candidate.element.setPointerCapture(e.pointerId);
      } catch {
        // Ignore capture failure on detached node.
      }
      dragHint.textContent =
        ids.length === 1
          ? 'Rebase this change and all descendants — Drop onto destination'
          : `Rebase ${ids.length} selected changes — Drop onto destination`;
      dragHint.hidden = false;
      rowsEl.classList.add('drag-active');
      dragFrame = requestAnimationFrame(dragTick);
    }
    e.preventDefault();
    dragState.x = e.clientX;
    dragState.y = e.clientY;
    moveDragTarget();
  },
  true,
);

document.addEventListener(
  'pointerup',
  (e) => {
    if (!dragCandidate || dragCandidate.pointerId !== e.pointerId) return;
    if (!dragState) {
      clearDrag();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    suppressDragClickUntil = Date.now() + 350;
    const target = targetAt(e.clientX, e.clientY);
    const ids = [...dragState.ids];
    const affected = [...dragState.affected];
    const action: TargetAction = ids.length === 1 ? 'rebaseTree' : 'rebase';
    clearDrag();
    if (!target || !dragAllowed()) return;
    squash = { id: ids[0], ids, affected, action, waiting: true, target };
    paintSquash();
    api.postMessage({ type: 'dragRebase', ids, target });
  },
  true,
);

document.addEventListener(
  'pointercancel',
  (e) => {
    if (dragCandidate?.pointerId === e.pointerId) {
      if (dragState) suppressDragClickUntil = Date.now() + 350;
      clearDrag();
    }
  },
  true,
);
document.addEventListener(
  'lostpointercapture',
  (e) => {
    if (dragCandidate?.pointerId === e.pointerId) clearDrag();
  },
  true,
);
window.addEventListener('blur', () => {
  if (dragCandidate) clearDrag();
});
document.addEventListener(
  'click',
  (e) => {
    if (Date.now() < suppressDragClickUntil && rowsEl.contains(e.target as Node)) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  },
  true,
);
document.addEventListener(
  'keydown',
  (e) => {
    if (e.key === 'Escape' && dragCandidate) {
      if (dragState) suppressDragClickUntil = Date.now() + 350;
      clearDrag();
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  },
  true,
);

function renderRows(data: BigGraphRow[], isTruncated: boolean) {
  if (dragCandidate && JSON.stringify(graphRows) === JSON.stringify(data)) return;
  clearDrag();
  const hadRowFocus = rowsEl.contains(document.activeElement);
  rowsEl.replaceChildren();
  graphRows = data;
  rowsById = new Map(data.map((r) => [r.id, r]));
  truncated = isTruncated;
  loadMoreBtn.hidden = !truncated;

  if (mergeMode && !mergeMode.waiting) {
    mergeMode.ids = mergeMode.ids.filter((id) => rowsById.has(id));
  }

  const computedWidth = Math.max(minGraphWidth, Math.max(1, ...data.map((r) => r.width)) * laneWidth + graphGutter);
  applyGraphWidth(computedWidth);

  for (const r of data) {
    const tr = document.createElement('tr');
    tr.dataset.id = r.id;
    tr.classList.toggle('current', !!r.current);
    if (r.conflict) {
      tr.title = 'Unresolved conflicts';
      tr.setAttribute('aria-label', `${r.description || r.change} — Unresolved conflicts`);
    }
    tr.classList.toggle('abandon-preview', previewIds.has(r.id));

    const g = tr.insertCell();
    g.style.width = `${computedWidth}px`;
    g.style.minWidth = `${computedWidth}px`;
    const spacer = document.createElement('span');
    spacer.className = 'graph-spacer';
    g.append(spacer);

    const d = tr.insertCell();
    if (r.current && r.conflict) {
      const b = document.createElement('small');
      b.className = 'working';
      b.textContent = r.current;
      d.append(b);
    }

    const locals = new Set((r.bookmarks || '').split(' ').filter(Boolean));
    const remotes = new Map<string, Set<string>>();
    for (const ref of (r.remotes || '').split(' ').filter(Boolean)) {
      const at = ref.lastIndexOf('@');
      if (at < 1) continue;
      const name = ref.slice(0, at);
      const remote = ref.slice(at + 1);
      if (!remote || remote === 'git') continue;
      if (!remotes.has(name)) remotes.set(name, new Set());
      remotes.get(name)!.add(remote);
    }

    const appendBadge = (name: string, remoteNames: string[], local: boolean) => {
      const b = document.createElement('small');
      b.className = local ? 'bookmark' : 'bookmark remote-only';
      const chip = document.createElement('span');
      chip.className = 'branch-icon';
      chip.style.backgroundColor = paletteColor(r.color);
      chip.style.color = paletteTextColor(r.color);
      chip.append(branchIconSvg());
      b.append(chip);

      const label = document.createElement('span');
      label.textContent = local ? name : `${remoteNames[0]}/${name}`;
      if (!local) label.className = 'remote-only';
      b.append(label);

      for (const remote of local ? remoteNames : []) {
        const part = document.createElement('span');
        part.className = 'remote-name';
        part.textContent = remote;
        part.dataset.jjBookmark = name;
        part.dataset.jjRemote = remote;
        b.append(part);
      }

      b.dataset.jjBookmark = name;
      b.dataset.jjRemote = local ? '' : remoteNames[0];
      b.title = local
        ? [name, ...remoteNames.map((remote) => `${name}@${remote}`)].join(', ')
        : remoteNames.map((remote) => `${name}@${remote}`).join(', ');
      d.append(b);
    };

    for (const name of locals) appendBadge(name, [...(remotes.get(name) || [])], true);
    for (const [name, names] of remotes) {
      if (!locals.has(name)) {
        for (const remote of names) appendBadge(name, [remote], false);
      }
    }

    const description = document.createElement('span');
    description.className = 'commit-description';
    description.textContent = r.description || '';
    d.append(description);

    for (const v of [r.author, r.date, r.change, r.id.slice(0, 12)]) {
      tr.insertCell().textContent = v;
    }

    tr.tabIndex = -1;
    bindDrag(tr, r);
    tr.onclick = (e) => {
      if (mergeMode) {
        toggleMerge(r.id);
        return;
      }
      if (squash) {
        if (squash.waiting || squash.ids.includes(r.id) || (squash.action !== 'rebase' && /^0+$/.test(r.id))) return;
        squash.waiting = true;
        squash.target = r.id;
        paintSquash();
        api.postMessage({ type: 'squashTarget', id: r.id });
        return;
      }
      if (previewIds.size) return;
      selectRow(r.id, e);
      if (!e.ctrlKey && !e.metaKey && !e.shiftKey) toggleDetails(r.id);
      else if (detailId) closeDetails();
    };
    tr.ondblclick = (e) => {
      if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !squash && !mergeMode && !previewIds.size) {
        openRowDiff(r.id);
      }
    };
    tr.oncontextmenu = (e) => showMenu(e, r);
    tr.onkeydown = (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (squash || mergeMode) tr.click();
        else if (!previewIds.size && selectedIds.size <= 1) openRowDiff(r.id);
        return;
      }
      if (!squash && !mergeMode && !previewIds.size && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        e.preventDefault();
        const i = graphRows.findIndex((item) => item.id === r.id);
        const next = graphRows[i + (e.key === 'ArrowUp' ? -1 : 1)];
        if (next) {
          if ((e.ctrlKey || e.metaKey) && !e.shiftKey) {
            focusId = next.id;
            paintSelection();
            focusRow(next.id);
          } else {
            selectRow(next.id, e);
          }
        }
        return;
      }
      if (!squash && !mergeMode && !previewIds.size && e.key === ' ') {
        e.preventDefault();
        selectRow(r.id, { ctrlKey: true });
        return;
      }
      if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
        showMenu({}, r);
      }
    };

    rowsEl.append(tr);
  }

  paintSelection();
  paintSquash();
  paintMerge();
  if (detailId) showDetails();
  else drawGraph();
  if (hadRowFocus && focusId) focusRow(focusId);
}

window.addEventListener('message', ({ data: m }: MessageEvent<HostToBigMessage>) => {
  if (settingsUI.handleMessage(m)) return;
  if (m.type === 'fetchBusy') {
    (document.getElementById('fetch') as HTMLButtonElement).disabled = !!m.busy;
    return;
  }
  if (m.type === 'commitDetails') {
    if (m.id === detailId && m.token === detailToken) {
      detailData = m.details ?? { error: m.error || 'Details unavailable' };
      showDetails();
    }
    return;
  }
  if (m.type === 'mergeClear') {
    mergeMode = null;
    paintMerge();
    return;
  }
  if (m.type === 'squashStart') {
    if (detailId) closeDetails();
    squash = { id: m.id, ids: m.ids || [m.id], action: m.action || 'squash', waiting: false };
    paintSquash();
    return;
  }
  if (m.type === 'squashConfirmShow') {
    showSquashConfirm(m);
    return;
  }
  if (m.type === 'squashClear') {
    squashDialog.hidden = true;
    squash = null;
    paintSquash();
    return;
  }
  if (m.type === 'squashRetry') {
    if (squash) {
      squash.waiting = false;
      paintSquash();
    }
    return;
  }
  if (m.type === 'abandonPreview') {
    previewIds.clear();
    for (const id of m.ids) previewIds.add(id);
    const visible = applyPreview();
    abandonMessage.textContent =
      `Abandon ${m.count} changes, including all descendants?` +
      (m.count > visible ? ` ${m.count - visible} not visible.` : '') +
      ' Uncommitted changes may be lost.';
    abandonDialog.hidden = false;
    document.getElementById('cancelAbandon')!.focus();
    return;
  }
  if (m.type === 'abandonClear') {
    clearPreview();
    return;
  }
  if (m.type === 'error') {
    errorEl.textContent = m.message;
    return;
  }
  errorEl.textContent = '';
  if (m.type === 'rows') {
    renderRows(m.rows, m.truncated);
  }
});

refresh();
