import path from 'node:path';
import * as vscode from 'vscode';
import { runAction, runBatch, type TargetSelection, writeWithImmutable } from './actions';
import type { OpenDescribeFn } from './describe';
import { openCommitDiff, safePath } from './diff';
import { fetchBranches } from './fetch';
import * as history from './history';
import {
  createJjRunner,
  formatCliError,
  isRootCommitId,
  isWorkspaceFileUri,
  readCommitFieldMap,
  runJj,
} from './jjClient';
import { createJjWatcher, hasJjDirectory, repository } from './repository';
import { lanes } from './shared/graph';
import type {
  HostToMiniMessage,
  MiniGraphRow,
  MiniGraphRowData,
  MiniToHostMessage,
  TargetAction,
  TargetConfirmPayload,
} from './shared/messages';

const viewId = 'jjGraphStudio.miniGraph';
const DEFAULT_LIMIT = 80;
const MAX_LIMIT = 5000;

const template =
  'commit_id ++ "\\x1f" ++ parents.map(|p| p.commit_id()).join(" ") ++ "\\x1f" ++ if(current_working_copy, "@", "") ++ "\\x1f" ++ if(conflict, "1", "0") ++ "\\x1f" ++ if(parents.any(|p| p.conflict()), "1", "0") ++ "\\x1f" ++ local_bookmarks.map(|b| b.name()).join(" ") ++ "\\x1f" ++ remote_bookmarks.map(|b| b.name() ++ "@" ++ b.remote()).join(" ") ++ "\\x1f" ++ description.first_line() ++ "\\x1e"';

export function parseRows(raw: string): MiniGraphRowData[] {
  return raw
    .split('\x1e')
    .filter(Boolean)
    .map((line) => {
      const [id, parents, current, conflict, parentConflict, bookmarks, remotes, ...description] = line.split('\x1f');
      return {
        id,
        parents: (parents || '').split(' ').filter(Boolean),
        current: current === '@',
        conflict: conflict === '1',
        resolvedConflict: conflict === '0' && parentConflict === '1',
        bookmarks: (bookmarks || '').split(' ').filter(Boolean),
        remotes: (remotes || '').split(' ').filter((v) => v && !v.endsWith('@git')),
        description: description.join('\x1f'),
      };
    })
    .filter((r) => /^[0-9a-f]+$/.test(r.id));
}

interface NativeActionSpec {
  type: 'openDiff' | 'action' | 'batch';
  action: string | null;
  scope: 'single' | 'multi' | 'both';
  enable: string;
}

const nativeActions: Record<string, NativeActionSpec> = {
  openDiff: { type: 'openDiff', action: null, scope: 'single', enable: '' },
  compare: { type: 'batch', action: 'compare', scope: 'multi', enable: 'jjMiniPair' },
  describe: { type: 'action', action: 'describe', scope: 'single', enable: 'jjMiniMutableSelection' },
  edit: { type: 'action', action: 'edit', scope: 'single', enable: 'jjMiniMutableSelection' },
  child: { type: 'action', action: 'child', scope: 'single', enable: 'jjMiniMutableSelection' },
  before: { type: 'action', action: 'before', scope: 'single', enable: 'jjMiniMutableSelection' },
  after: { type: 'action', action: 'after', scope: 'single', enable: 'jjMiniMutableSelection' },
  squash: { type: 'batch', action: 'squash', scope: 'both', enable: 'jjMiniMutableSelection' },
  duplicate: { type: 'batch', action: 'duplicate', scope: 'both', enable: 'jjMiniMutableSelection' },
  rebase: { type: 'batch', action: 'rebase', scope: 'both', enable: 'jjMiniMutableSelection' },
  copy: { type: 'action', action: 'copy', scope: 'single', enable: 'jjMiniMutableSelection' },
  copyMany: { type: 'batch', action: 'copy', scope: 'multi', enable: '' },
  bookmark: { type: 'action', action: 'bookmark', scope: 'single', enable: 'jjMiniMutableSelection' },
  abandon: { type: 'batch', action: 'abandon', scope: 'both', enable: 'jjMiniMutableSelection' },
};

interface HistoryModeState {
  kind: 'file' | 'evolution';
  root: string;
  folder: string;
  path?: string;
  id?: string;
  limit: number;
  back?: HistoryModeState | null;
}

export function miniHtml(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  const media = (file: string) => webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', file));
  const sharedCss = media('shared.css');
  const miniCss = media('miniGraph.css');
  const scriptUri = media('miniGraph.js');
  const csp = webview.cspSource;
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${csp}; script-src ${csp};">
  <link rel="stylesheet" href="${sharedCss}">
  <link rel="stylesheet" href="${miniCss}">
</head>
<body>
  <div id="fileHistory" hidden>
    <div class="history-line">
      <span id="historyName"></span>
      <button id="historyExit" aria-label="Exit history mode">×</button>
    </div>
    <div class="history-line">
      <span id="historyCount"></span>
      <button id="historyPrev" title="Previous change">↑</button>
      <button id="historyNext" title="Next change">↓</button>
    </div>
    <button id="historyMore" hidden>Load Older Revisions</button>
  </div>
  <div id="mode" hidden>
    <span id="modeText"></span>
    <button id="mergeApply" hidden>Merge</button>
    <button id="cancel">Cancel</button>
  </div>
  <div id="message">Loading JJ history…</div>
  <div id="canvas">
    <div id="list" role="list"></div>
    <svg id="graph" aria-hidden="true"></svg>
  </div>
  <button id="loadMore" class="load-more" hidden>Load Older Revisions</button>
  <script src="${scriptUri}"></script>
</body>
</html>`;
}

export function registerMiniGraph(
  context: vscode.ExtensionContext,
  openDescribe: OpenDescribeFn,
  onChanged: (cwd: string, origin?: unknown) => void = () => {},
): () => void {
  let view: vscode.WebviewView | null = null;
  let ready = false;
  let disposed = false;
  let busy = false;
  let queued = false;
  let generation = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let last = '';
  let lastQuery: { folder: string; limit: number; raw: string; result: HostToMiniMessage } | null = null;
  let preferred: string | null = null;
  let model: Extract<HostToMiniMessage, { type: 'rows' }> | null = null;
  let operating = false;
  let limit = DEFAULT_LIMIT;
  let watchedRoot: string | null = null;
  let repoWatcher: vscode.Disposable | null = null;
  let pendingTarget: {
    ids: string[];
    action: TargetAction;
    rows: Map<string, MiniGraphRow>;
    resolve: (value: TargetSelection | null) => void;
  } | null = null;
  let historyMode: HistoryModeState | null = null;

  const send = (m: HostToMiniMessage) => view?.webview.postMessage(m);

  function ensureWatcher(root: string | null) {
    if (watchedRoot === root) return;
    repoWatcher?.dispose();
    repoWatcher = null;
    watchedRoot = root;
    if (root && !disposed) {
      repoWatcher = createJjWatcher(vscode, root, () => {
        if (!repository.isWriting(root)) void refresh();
      });
    }
  }

  const refresh = async (): Promise<void> => {
    if (disposed || !view?.visible || !ready) return;
    if (operating || busy) {
      queued = true;
      return;
    }
    busy = true;
    queued = false;
    const revision = generation;
    const active = view;

    try {
      const folders = (vscode.workspace.workspaceFolders || []).filter((f) => isWorkspaceFileUri(f.uri));
      const activeFolder =
        vscode.window.activeTextEditor &&
        vscode.workspace.getWorkspaceFolder(vscode.window.activeTextEditor.document.uri);
      if (activeFolder) preferred = activeFolder.uri.toString();
      const ordered = [...folders].sort(
        (a, b) => Number(b.uri.toString() === preferred) - Number(a.uri.toString() === preferred),
      );

      let result: HostToMiniMessage | null = null;
      let problem = '';
      let activeRoot: string | null = null;

      if (!vscode.workspace.isTrusted) {
        problem = 'Trust this workspace to view JJ history.';
      } else if (historyMode) {
        const mode = historyMode;
        const jj = history.jjAt(mode.root);
        activeRoot = mode.root;
        try {
          if (mode.kind === 'file' && mode.path) {
            const raw = await jj([
              '--ignore-working-copy',
              'log',
              '--no-graph',
              '-r',
              history.revset,
              '-n',
              String(mode.limit),
              '-T',
              template,
            ]);
            const rows = lanes(parseRows(raw));
            const hits = await history.fileHistoryIds(jj, mode.path);
            const hitSet = new Set(hits);
            result = {
              type: 'rows',
              folder: mode.folder,
              rows: rows.map((r) => ({ ...r, historyHit: hitSet.has(r.id) })),
              history: {
                kind: 'file',
                path: mode.path,
                total: Math.min(hits.length, 10000),
                capped: hits.length > 10000,
                limit: mode.limit,
                shown: rows.filter((r) => hitSet.has(r.id)).length,
              },
            };
          } else if (mode.id) {
            const rows = lanes(await history.evolutionRows(jj, mode.id));
            result = {
              type: 'rows',
              folder: mode.folder,
              rows,
              history: {
                kind: 'evolution',
                path: mode.path || '',
                id: mode.id,
                shown: rows.length,
                total: rows.length,
                canBack: !!mode.back,
              },
            };
          }
        } catch (e) {
          result = {
            type: 'rows',
            folder: mode.folder,
            rows: [],
            history: {
              kind: mode.kind,
              path: mode.path || '',
              id: mode.id,
              shown: 0,
              total: 0,
              canBack: !!mode.back,
              error: formatCliError(e),
            },
          };
        }
      } else {
        for (const folder of ordered) {
          if (!(await hasJjDirectory(folder.uri.fsPath))) continue;
          try {
            const canonicalRoot = await repository.root(folder.uri.fsPath);
            if (repository.isWriting(canonicalRoot)) {
              queued = true;
              return;
            }
            activeRoot = canonicalRoot;
            const raw = await runJj(
              canonicalRoot,
              ['log', '--no-graph', '-r', 'all() | ::remote_bookmarks()', '-n', String(limit + 1), '-T', template],
              { maxBuffer: 8 * 1024 * 1024, timeout: 15_000 },
            );
            const key = folder.uri.toString();
            if (lastQuery?.folder === key && lastQuery.limit === limit && lastQuery.raw === raw) {
              result = lastQuery.result;
            } else {
              const parsed = parseRows(raw);
              const truncated = parsed.length > limit;
              const rows = lanes(truncated ? parsed.slice(0, limit) : parsed);
              result = { type: 'rows', rows, folder: key, truncated, limit };
              lastQuery = { folder: key, limit, raw, result };
            }
            break;
          } catch (e: unknown) {
            const err = e as { code?: string };
            const msg = formatCliError(e);
            if (err.code === 'ENOENT') {
              problem = 'JJ executable not found.';
              break;
            }
            if (!/no jj repo|no repository|not a jj repo|no jujutsu repo|there is no jj repo/i.test(msg)) {
              problem = msg.trim();
            }
          }
        }
      }

      ensureWatcher(activeRoot);
      if (!result) {
        result = {
          type: 'empty',
          message: problem || (ordered.length ? 'No Jujutsu repository found.' : 'Open a Jujutsu workspace.'),
        };
      }
      if (view === active && ready && active.visible && !disposed && !operating && revision === generation) {
        const key = JSON.stringify(result);
        if (key !== last) {
          const ok = await active.webview.postMessage(result);
          if (ok && view === active) {
            last = key;
            model = result.type === 'rows' ? result : null;
          }
        }
      }
    } finally {
      busy = false;
      if (queued && !operating && !disposed) {
        queued = false;
        void refresh();
      }
    }
  };

  async function beginHistory(kind: 'file' | 'evolution', arg: unknown, id?: string) {
    if (!vscode.workspace.isTrusted || operating) return;
    try {
      const uri = (arg as { resourceUri?: vscode.Uri } | undefined)?.resourceUri ?? (arg as vscode.Uri | undefined);
      const cwd = kind === 'file' ? uri?.fsPath : (arg as string | undefined);
      if (typeof cwd !== 'string') return;
      const actual = vscode.Uri.file(cwd);
      const folder = vscode.workspace.getWorkspaceFolder(actual);
      if (!folder) throw Error('Open a JJ workspace first.');
      const root = await repository.root(kind === 'file' ? folder.uri.fsPath : cwd, true);
      const p =
        kind === 'file'
          ? path.relative(root, cwd).split(path.sep).join('/')
          : historyMode?.root === root
            ? historyMode.path
            : undefined;
      if (kind === 'file' && p !== undefined) safePath(root, p);
      if (kind === 'evolution') {
        if (!id) throw Error('Invalid revision');
        await history.revisionInfo(history.jjAt(root), id);
      }
      historyMode =
        kind === 'file'
          ? { kind, root, folder: folder.uri.toString(), path: p, limit: 500 }
          : {
              kind,
              root,
              folder: folder.uri.toString(),
              id,
              path: p,
              limit: 500,
              back: historyMode?.kind === 'file' && historyMode.root === root ? historyMode : null,
            };
      generation++;
      last = '';
      lastQuery = null;
      await vscode.commands.executeCommand(`${viewId}.focus`);
      void refresh();
    } catch (e) {
      vscode.window.showErrorMessage(`JJ History: ${formatCliError(e)}`);
    }
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('jjGraphStudio.history.file', (arg) => beginHistory('file', arg)),
    vscode.commands.registerCommand('jjGraphStudio.history.evolution', (cwd: string, id: string) =>
      beginHistory('evolution', cwd, id),
    ),
  );

  function finishTarget(value: TargetSelection | null) {
    if (pendingTarget) {
      const p = pendingTarget;
      pendingTarget = null;
      p.resolve(value);
    }
  }

  async function handle(v: vscode.WebviewView, m: MiniToHostMessage) {
    if (view !== v || disposed || !m || typeof m !== 'object') return;
    if (m.type === 'ready') {
      ready = true;
      last = '';
      start();
      return;
    }
    if (m.type === 'cancel') {
      finishTarget(null);
      return;
    }
    if (m.type === 'target') {
      if (!pendingTarget) return;
      const r = pendingTarget.rows.get(m.id);
      if (!r || pendingTarget.ids.includes(r.id) || (pendingTarget.action === 'squash' && isRootCommitId(r.id))) {
        return;
      }
      finishTarget({ rev: r.id, label: r.id.slice(0, 12), relation: 'Destination' });
      return;
    }
    if (m.type === 'refresh') {
      last = '';
      lastQuery = null;
      void refresh();
      return;
    }
    if (m.type === 'loadMore') {
      if (operating || historyMode) return;
      limit = Math.min(MAX_LIMIT, limit + DEFAULT_LIMIT);
      last = '';
      lastQuery = null;
      void refresh();
      return;
    }

    if (historyMode) {
      if (operating || !vscode.workspace.isTrusted) return;
      const mode = historyMode;
      if (m.type === 'historyExit') {
        historyMode = mode.back || null;
        generation++;
        last = '';
        lastQuery = null;
        void refresh();
        return;
      }
      if (m.type === 'historyMore' && mode.kind === 'file') {
        mode.limit = Math.min(5000, mode.limit + 500);
        generation++;
        last = '';
        void refresh();
        return;
      }
      if (!model || model.folder !== mode.folder || model.history?.kind !== mode.kind) return;
      const targetIds = 'ids' in m ? m.ids : undefined;
      const r = model.rows.find((row) => row.id === targetIds?.[0]);
      if (!r) return;
      if (m.type === 'historyEvolution' && mode.kind === 'file') {
        await beginHistory('evolution', mode.root, r.id);
        return;
      }
      operating = true;
      try {
        if (mode.kind === 'file' && m.type === 'historyDiff' && r.historyHit && mode.path) {
          await history.openHistoryFile(mode.root, r.id, mode.path);
        } else if (mode.kind === 'evolution' && mode.id) {
          if (m.type === 'historySplit' && r.id !== mode.id) {
            if (await history.splitSnapshot(mode.root, mode.id, r.id, onChanged)) {
              historyMode = mode.back || null;
              generation++;
              lastQuery = null;
            }
          } else if (m.type === 'historyCompare' && r.id !== mode.id) {
            await history.openEvolutionDiff(mode.root, r.id, mode.id, mode.path);
          } else if (m.type === 'historyDiff') {
            if (!r.parents.length) {
              vscode.window.showInformationMessage('No recorded predecessor for this version.');
              return;
            }
            let from = r.parents[0];
            if (r.parents.length > 1) {
              const picked = await vscode.window.showQuickPick(
                r.parents.map((id) => ({ label: id.slice(0, 12), id })),
                { title: 'Select predecessor to compare' },
              );
              if (!picked) return;
              from = picked.id;
            }
            await history.openEvolutionDiff(mode.root, from, r.id, mode.path);
          }
        }
      } catch (e) {
        vscode.window.showErrorMessage(`JJ History: ${formatCliError(e)}`);
      } finally {
        operating = false;
        last = '';
        send({ type: 'done' });
        void refresh();
      }
      return;
    }

    const msgFolder = 'folder' in m ? m.folder : null;
    if (operating || !model || msgFolder !== model.folder || !vscode.workspace.isTrusted) {
      send({ type: 'done' });
      return;
    }
    const folder = (vscode.workspace.workspaceFolders || []).find((f) => f.uri.toString() === model!.folder);
    if (!folder) {
      send({ type: 'done' });
      return;
    }
    const cwd = folder.uri.fsPath;
    const rows = new Map(model.rows.map((r) => [r.id, r]));
    const ids = 'ids' in m && Array.isArray(m.ids) ? m.ids : [];
    const action = 'action' in m ? m.action : null;
    if (ids.length > MAX_LIMIT || new Set(ids).size !== ids.length || ids.some((id) => !rows.has(id))) {
      send({ type: 'done' });
      return;
    }

    const jj = createJjRunner(cwd);
    const alive = () => !disposed && view === v;

    const confirmTarget = async (d: TargetConfirmPayload): Promise<boolean> => {
      const rebase = d.action === 'rebase' || d.action === 'rebaseTree';
      const button = rebase ? 'Rebase' : 'Squash';
      const desc = (s: string) => String(s || '(empty description)').slice(0, 400);
      send({ type: 'highlight', ids: d.descendants || d.sources || [d.source], target: d.target });
      const detail =
        `From: ${desc(d.sourceDescription)}\nInto: ${desc(d.targetDescription)}\n\n` +
        (d.action === 'rebaseTree'
          ? `Move this change and all descendants (${d.descendants?.length ?? 1} changes total).`
          : rebase
            ? 'Move selected changes onto the destination.'
            : 'Merge changes and descriptions into the destination.');
      return (await vscode.window.showInformationMessage(`${button} changes?`, { modal: true, detail }, button)) === button && alive();
    };

    const confirmAbandon = async (entries: Array<{ id: string; label: string }>): Promise<boolean> => {
      send({ type: 'highlight', ids: entries.map((e) => e.id), abandon: true });
      return (
        (await vscode.window.showWarningMessage(
          `Abandon ${entries.length} changes?`,
          {
            modal: true,
            detail: 'Includes all descendants, including changes outside this view. Uncommitted changes may be lost.',
          },
          'Abandon',
        )) === 'Abandon' && alive()
      );
    };

    const pickTarget = (source: string[], kind: TargetAction): Promise<TargetSelection | null> =>
      new Promise((resolve) => {
        if (!alive() || !v.visible) {
          resolve(null);
          return;
        }
        pendingTarget = { ids: source, action: kind, rows, resolve };
        send({ type: 'pickTarget', ids: source, action: kind });
      });

    operating = true;
    let release: (() => void) | undefined;
    try {
      const mutating =
        m.type === 'history' ||
        m.type === 'dragRebase' ||
        (m.type === 'action' && action !== 'describe' && action !== 'copy') ||
        (m.type === 'batch' && action !== 'compare' && action !== 'copy');
      if (mutating) release = await repository.acquire(cwd);

      let changed = false;
      if (m.type === 'fetch') {
        changed = await fetchBranches(cwd, { alive });
      } else if (m.type === 'history' && (action === 'undo' || action === 'redo')) {
        changed = (await writeWithImmutable(jj, [action])) !== null;
      } else if (m.type === 'openDiff' && ids.length === 1) {
        await openCommitDiff(cwd, ids[0]);
      } else if (
        m.type === 'action' &&
        ids.length === 1 &&
        !isRootCommitId(ids[0]) &&
        action &&
        ['describe', 'copy', 'edit', 'child', 'before', 'after', 'duplicate', 'bookmark', 'abandon', 'squash'].includes(
          action,
        )
      ) {
        if (action === 'describe') {
          const canonicalRoot = await repository.root(cwd);
          await openDescribe(jj, ids[0], canonicalRoot, async (write) => {
            if (operating) throw Error('Another JJ operation is running. Save again when it finishes.');
            operating = true;
            try {
              await repository.withWrite(canonicalRoot, write);
              onChanged(canonicalRoot, refresh);
            } finally {
              operating = false;
              last = '';
              void refresh();
            }
          });
        } else {
          changed = await runAction(jj, ids[0], action, confirmAbandon, (id) => pickTarget([id], 'squash'), confirmTarget);
        }
      } else if (
        m.type === 'batch' &&
        ids.length &&
        action &&
        ['duplicate', 'squash', 'rebase', 'abandon', 'merge', 'compare', 'copy'].includes(action)
      ) {
        if (action === 'compare' && ids.length === 2) {
          const order = [...rows.keys()].filter((id) => ids.includes(id));
          await openCommitDiff(cwd, order[0], order[1]);
        } else if (action === 'copy') {
          const idSet = new Set(ids);
          const ordered = [...rows.keys()].filter((id) => idSet.has(id));
          const map = await readCommitFieldMap(jj, ordered, 'change_id');
          await vscode.env.clipboard.writeText(ordered.map((id) => (map.get(id) ?? '').trim()).filter(Boolean).join('\n'));
        } else if (action !== 'compare') {
          if (action === 'merge') {
            const choice = await vscode.window.showInformationMessage(
              'Create merge change?',
              { modal: true, detail: `Merge ${ids.length} selected parents in selection order.` },
              'Merge',
            );
            if (choice !== 'Merge' || !alive()) return;
          }
          changed = await runBatch(jj, ids, action, { confirmAbandon, pickTarget, confirmTarget });
        }
      } else if (m.type === 'dragRebase' && ids.length && rows.has(m.target) && !ids.includes(m.target)) {
        const target = rows.get(m.target)!;
        changed = await runBatch(jj, ids, ids.length === 1 ? 'rebaseTree' : 'rebase', {
          confirmAbandon,
          confirmTarget,
          pickTarget: async () => ({ rev: target.id, label: target.id.slice(0, 12), relation: 'Drop target' }),
        });
      }
      if (changed) {
        release?.();
        release = undefined;
        onChanged(cwd, refresh);
      }
    } catch (e) {
      vscode.window.showErrorMessage(`JJ History: ${formatCliError(e)}`);
    } finally {
      release?.();
      finishTarget(null);
      operating = false;
      last = '';
      lastQuery = null;
      if (alive()) send({ type: 'done' });
      void refresh();
    }
  }

  for (const [name, type, section] of [
    ['fileDiff', 'historyDiff', 'jjMiniFileHistory'],
    ['fileEvolution', 'historyEvolution', 'jjMiniFileHistory'],
    ['evolutionDiff', 'historyDiff', 'jjMiniEvolution'],
    ['evolutionCompare', 'historyCompare', 'jjMiniEvolution'],
    ['evolutionSplit', 'historySplit', 'jjMiniEvolution'],
  ] as const) {
    context.subscriptions.push(
      vscode.commands.registerCommand(`jjGraphStudio.mini.${name}`, (ctx: Record<string, unknown> | undefined) => {
        if (
          !view?.visible ||
          !ready ||
          operating ||
          ctx?.webview !== viewId ||
          ctx.webviewSection !== section ||
          ctx.jjMiniFolder !== model?.folder ||
          typeof ctx.jjMiniClicked !== 'string'
        ) {
          return;
        }
        return handle(view, { type, ids: [ctx.jjMiniClicked], folder: model!.folder } as MiniToHostMessage);
      }),
    );
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('jjGraphStudio.mini.evolution', (ctx: Record<string, unknown> | undefined) => {
      if (
        !view?.visible ||
        !ready ||
        operating ||
        historyMode ||
        ctx?.webview !== viewId ||
        ctx.webviewSection !== 'jjMiniCommit' ||
        ctx.jjMiniFolder !== model?.folder ||
        typeof ctx.jjMiniClicked !== 'string' ||
        !model!.rows.some((r) => r.id === ctx.jjMiniClicked)
      ) {
        return;
      }
      const folder = vscode.workspace.workspaceFolders?.find((f) => f.uri.toString() === model!.folder);
      if (folder) return beginHistory('evolution', folder.uri.fsPath, ctx.jjMiniClicked);
    }),
  );

  for (const [name, spec] of Object.entries(nativeActions)) {
    context.subscriptions.push(
      vscode.commands.registerCommand(`jjGraphStudio.mini.${name}`, async (ctx: Record<string, unknown> | undefined) => {
        if (
          historyMode ||
          !view?.visible ||
          !ready ||
          operating ||
          !model ||
          !ctx ||
          ctx.webview !== viewId ||
          ctx.webviewSection !== 'jjMiniCommit' ||
          ctx.jjMiniFolder !== model.folder ||
          typeof ctx.jjMiniIds !== 'string' ||
          typeof ctx.jjMiniClicked !== 'string'
        ) {
          return;
        }
        let ids: unknown;
        try {
          ids = JSON.parse(ctx.jjMiniIds);
        } catch {
          return;
        }
        if (
          !Array.isArray(ids) ||
          !ids.length ||
          ids.length > MAX_LIMIT ||
          new Set(ids).size !== ids.length ||
          !ids.includes(ctx.jjMiniClicked) ||
          ids.some((id): id is string => typeof id !== 'string' || !model!.rows.some((r) => r.id === id))
        ) {
          return;
        }
        const validIds = ids as string[];
        if (
          (spec.scope === 'single' && validIds.length !== 1) ||
          (spec.scope === 'multi' && validIds.length < 2) ||
          (name === 'compare' && validIds.length !== 2) ||
          (spec.enable === 'jjMiniMutableSelection' && validIds.some((id) => isRootCommitId(id)))
        ) {
          return;
        }
        const type = validIds.length === 1 && ['squash', 'duplicate', 'abandon'].includes(name) ? 'action' : spec.type;
        send({ type: 'nativeStart', ids: validIds });
        await handle(view, { type, action: spec.action, ids: validIds, folder: model.folder } as MiniToHostMessage);
      }),
    );
  }

  for (const action of ['undo', 'redo', 'merge', 'fetch', 'refresh'] as const) {
    context.subscriptions.push(
      vscode.commands.registerCommand(`jjGraphStudio.mini.title.${action}`, () => {
        if (view?.visible && ready && (!historyMode || action === 'refresh')) {
          send({ type: 'titleAction', action });
        }
      }),
    );
  }

  const stop = () => {
    if (timer) clearInterval(timer);
    timer = undefined;
  };
  const start = () => {
    stop();
    if (view?.visible) {
      void refresh();
      timer = setInterval(() => {
        if (!busy && vscode.window.state.focused && watchedRoot) void refresh();
      }, 10_000);
    }
  };

  const provider: vscode.WebviewViewProvider = {
    resolveWebviewView(v) {
      stop();
      view = v;
      ready = false;
      last = '';
      v.webview.options = {
        enableScripts: true,
        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')],
      };
      const subscriptions = [
        v.webview.onDidReceiveMessage((m: MiniToHostMessage) => void handle(v, m)),
        v.onDidChangeVisibility(() => {
          if (view === v) {
            if (v.visible) {
              last = '';
              start();
            } else {
              stop();
              finishTarget(null);
            }
          }
        }),
        v.onDidDispose(() => {
          if (view === v) {
            stop();
            finishTarget(null);
            ensureWatcher(null);
            view = null;
            ready = false;
            last = '';
            lastQuery = null;
            model = null;
          }
          for (const s of subscriptions) s.dispose();
        }),
      ];
      v.webview.html = miniHtml(v.webview, context.extensionUri);
    },
  };

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(viewId, provider, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => void refresh()),
    vscode.window.onDidChangeActiveTextEditor(() => void refresh()),
    vscode.window.onDidChangeWindowState((s) => {
      if (s.focused && view?.visible) void refresh();
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => void refresh()),
    {
      dispose() {
        disposed = true;
        stop();
        ensureWatcher(null);
        finishTarget(null);
        view = null;
      },
    },
  );

  return () => {
    generation++;
    lastQuery = null;
    void refresh();
  };
}
