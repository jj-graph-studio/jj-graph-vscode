import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import * as vscode from 'vscode';
import {
  type AbandonEntry,
  runAction,
  runBatch,
  runBookmarkAction,
  type TargetSelection,
  writeWithImmutable,
} from './actions';
import type { OpenDescribeFn } from './describe';
import { openCommitDiff, openFileDiff } from './diff';
import { fetchBranches } from './fetch';
import {
  createGitRunner,
  createJjRunner,
  formatCliError,
  isRootCommitId,
  isWorkspaceFileUri,
  readCommitFieldMap,
} from './jjClient';
import { createJjWatcher, createRefreshQueue, repository } from './repository';
import { readDetails } from './scm';
import { createSettings } from './settings';
import { lanes } from './shared/graph';
import type {
  BigGraphRowData,
  BigToHostMessage,
  CommitDetails,
  HostToBigMessage,
  TargetAction,
  TargetConfirmPayload,
} from './shared/messages';

const DEFAULT_LIMIT = 500;
const MAX_LIMIT = 5000;

// Put description.first_line() LAST so any `\x1f` inside a commit message
// can never shift subsequent metadata fields.
const logTemplate =
  'commit_id ++ "\\x1f" ++ change_id.short() ++ "\\x1f" ++ parents.map(|p| p.commit_id()).join(" ") ++ "\\x1f" ++ author.name() ++ "\\x1f" ++ author.timestamp().format("%Y-%m-%d %H:%M") ++ "\\x1f" ++ local_bookmarks.map(|b| b.name()).join(" ") ++ "\\x1f" ++ remote_bookmarks.map(|b| b.name() ++ "@" ++ b.remote()).join(" ") ++ "\\x1f" ++ if(current_working_copy, "@", "") ++ "\\x1f" ++ if(conflict, "1", "0") ++ "\\x1f" ++ if(parents.any(|p| p.conflict()), "1", "0") ++ "\\x1f" ++ description.first_line() ++ "\\x1e"';

export function parseBigGraphRows(raw: string): BigGraphRowData[] {
  return raw
    .split('\x1e')
    .filter(Boolean)
    .map((line) => {
      const [id, change, parents, author, date, bookmarks, remotes, current, conflict, parentConflict, ...desc] =
        line.split('\x1f');
      return {
        id,
        change,
        parents: (parents || '').split(' ').filter(Boolean),
        description: desc.join('\x1f'),
        author,
        date,
        bookmarks,
        remotes,
        current,
        conflict: conflict === '1',
        resolvedConflict: conflict === '0' && parentConflict === '1',
      };
    });
}

function createDetailCache(read: (id: string) => Promise<CommitDetails>) {
  const cache = new Map<string, Promise<CommitDetails>>();
  return {
    async get(id: string): Promise<CommitDetails> {
      const hit = cache.get(id);
      if (hit) return hit;
      const pending = Promise.resolve().then(() => read(id));
      cache.set(id, pending);
      if (cache.size > 100) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      try {
        return await pending;
      } catch (e) {
        cache.delete(id);
        throw e;
      }
    },
    clear() {
      cache.clear();
    },
  };
}

export function bigGraphHtml(webview: vscode.Webview, extensionUri: vscode.Uri, panelKey: string): string {
  const media = (file: string) => webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', file));
  const sharedCss = media('shared.css');
  const bigCss = media('bigGraph.css');
  const scriptUri = media('bigGraph.js');
  const csp = webview.cspSource;
  const escapedPanelKey = panelKey.replace(/[^a-f0-9]/gi, '');

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${csp}; script-src ${csp};">
  <link rel="stylesheet" href="${sharedCss}">
  <link rel="stylesheet" href="${bigCss}">
</head>
<body data-panel-key="${escapedPanelKey}">
  <header>
    <div class="history-tools">
      <button id="undo" title="Undo" aria-label="Undo"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3 2 7l4 4 M2 7h7a4 4 0 0 1 4 4"/></svg></button>
      <button id="redo" title="Redo" aria-label="Redo"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3 2 7l4 4 M2 7h7a4 4 0 0 1 4 4" transform="translate(16 0) scale(-1 1)"/></svg></button>
      <button id="merge" title="Merge" aria-label="Merge"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 3v10 M12 3v2c0 4-8 2-8 6"/><circle cx="4" cy="2.5" r="1.5" fill="var(--vscode-editor-background)"/><circle cx="12" cy="2.5" r="1.5" fill="var(--vscode-editor-background)"/><circle cx="4" cy="13.5" r="1.5" fill="var(--vscode-editor-background)"/></svg></button>
      <button id="fetch" title="Fetch…" aria-label="Fetch"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 11H3a2.5 2.5 0 0 1-.2-5 4 4 0 0 1 7.7-1A3 3 0 0 1 13 11h-1M8 7v7m-3-3 3 3 3-3"/></svg></button>
      <button id="refresh" title="Refresh" aria-label="Refresh"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 6a5.3 5.3 0 1 0 .1 4 M13 2v4H9"/></svg></button>
    </div>
    <strong>JJ Graph Studio</strong>
    <input id="rev" value="all()" aria-label="Revset">
    <span id="count"></span>
    <button id="settings" title="JJ Config" aria-label="JJ Config"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 2h4l.6 3 2 .8 2.5-1.7 2.8 2.8-1.7 2.5.8 2L24 12l-3 .6-.8 2 1.7 2.5-2.8 2.8-2.5-1.7-2 .8-.6 3h-4l-.6-3-2-.8-2.5 1.7-2.8-2.8 1.7-2.5-.8-2L0 12l3-.6.8-2-1.7-2.5 2.8-2.8 2.5 1.7 2-.8z" transform="translate(2 2) scale(.8333)"/><circle cx="12" cy="12" r="3"/></svg></button>
  </header>
  <div id="squashBar" hidden><strong id="targetModeTitle">Squash into</strong><span id="squashHint" role="status"></span><button id="cancelSquash">Cancel</button></div>
  <div id="mergeBar" hidden><strong>Merge</strong><span id="mergeHint" role="status"></span><button id="cancelMerge">Cancel</button><button id="confirmMerge">Merge</button></div>
  <div id="dragHint" role="status" hidden></div>
  <div id="error" role="alert"></div>
  <main>
    <table role="grid" aria-multiselectable="true">
      <colgroup><col id="graphCol"><col><col><col><col><col></colgroup>
      <thead><tr><th id="graphHeader">Graph</th><th>Description</th><th>Author</th><th>Date</th><th>Change ID</th><th>Commit</th></tr></thead>
      <tbody id="rows"></tbody>
    </table>
    <button id="loadMore" class="load-more" hidden>Load Older Revisions</button>
    <svg id="graphLayer" aria-hidden="true"></svg>
  </main>
  <aside id="settingsPanel" aria-label="Repository Settings" hidden>
    <div class="settings-head">Repository Settings<button id="closeSettings" class="settings-close" title="Close" aria-label="Close">×</button></div>
    <div id="settingsContent"></div>
  </aside>
  <section id="abandonDialog" role="alertdialog" aria-labelledby="abandonTitle" aria-describedby="abandonMessage" hidden>
    <strong id="abandonTitle">Abandon changes?</strong>
    <p id="abandonMessage"></p>
    <div class="actions"><button id="cancelAbandon">Cancel</button><button id="confirmAbandon">Abandon</button></div>
  </section>
  <section id="squashDialog" role="dialog" aria-modal="true" aria-labelledby="squashTitle" hidden>
    <strong id="squashTitle">Squash changes</strong>
    <div class="squash-flow">
      <span class="flow-label">From</span>
      <div><div class="flow-description" id="squashFromDescription"></div><code id="squashFromId"></code></div>
      <span class="flow-label">Into</span>
      <div><div class="flow-description" id="squashIntoDescription"></div><code id="squashIntoId"></code></div>
    </div>
    <p id="squashNote" class="squash-note">Merge changes and descriptions into the destination.</p>
    <div class="actions"><button id="dismissSquash">Cancel</button><button id="confirmSquash">Squash</button></div>
  </section>
  <script src="${scriptUri}"></script>
</body>
</html>`;
}

export interface BigGraphRegistry {
  refreshOthers(origin?: unknown): void;
}

const BIG_COMMANDS = [
  'openDiff',
  'compare',
  'describe',
  'edit',
  'child',
  'before',
  'after',
  'squash',
  'duplicate',
  'rebase',
  'copy',
  'copyMany',
  'bookmark',
  'abandon',
  'refChild',
  'refEdit',
  'refRename',
  'refPush',
  'refTrack',
  'refUntrack',
  'refCopy',
  'refDelete',
  'evolution',
] as const;

export function registerBigGraph(
  context: vscode.ExtensionContext,
  openDescribe: OpenDescribeFn,
  refreshAll: (cwd: string, origin?: unknown) => void,
): BigGraphRegistry {
  const panels = new Map<string, vscode.WebviewPanel>();
  const panelRefreshers = new Map<string, () => Promise<void>>();
  const nativePanels = new Map<string, (name: string, ctx: Record<string, unknown>) => Promise<void> | void>();

  for (const name of BIG_COMMANDS) {
    context.subscriptions.push(
      vscode.commands.registerCommand(`jjGraphStudio.big.${name}`, (ctx: Record<string, unknown> | undefined) => {
        if (ctx?.webview === 'jjGraphStudio' && typeof ctx.jjBigPanel === 'string') {
          return nativePanels.get(ctx.jjBigPanel)?.(name, ctx);
        }
      }),
    );
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('jjGraphStudio.open', async () => {
      if (!vscode.workspace.isTrusted) {
        vscode.window.showWarningMessage('Trust this workspace before opening JJ Graph Studio.');
        return;
      }
      const folders = vscode.workspace.workspaceFolders;
      if (!folders?.length) {
        vscode.window.showErrorMessage('Open a JJ workspace first.');
        return;
      }
      const folder = folders.length === 1 ? folders[0] : await vscode.window.showWorkspaceFolderPick();
      if (!folder) return;

      let cwd = folder.uri.fsPath;
      try {
        cwd = await repository.root(cwd);
      } catch {
        // Keep folder fsPath so the panel can display the JJ error cleanly.
      }

      const existing = panels.get(cwd);
      if (existing) {
        existing.reveal(existing.viewColumn ?? vscode.ViewColumn.Active);
        return;
      }

      const panel = vscode.window.createWebviewPanel(
        'jjGraphStudio',
        'JJ Graph Studio',
        vscode.ViewColumn.Active,
        {
          enableScripts: true,
          retainContextWhenHidden: true,
          localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')],
        },
      );
      panel.iconPath = {
        light: vscode.Uri.joinPath(context.extensionUri, 'media', 'graph-tab-light.svg'),
        dark: vscode.Uri.joinPath(context.extensionUri, 'media', 'graph-tab-dark.svg'),
      };
      panels.set(cwd, panel);

      const jj = createJjRunner(cwd);
      const git = createGitRunner(cwd);

      let revset = 'all()';
      let limit = DEFAULT_LIMIT;
      let disposed = false;
      let actionBusy = false;
      let lastRaw: string | null = null;
      let pendingConfirm: ((confirm: boolean) => void) | null = null;
      let pendingSquash: { ids: string[]; action: TargetAction; resolve: (target: TargetSelection | null) => void } | null = null;
      let pendingSquashConfirm: ((confirmed: boolean) => void) | null = null;
      let visibleRows = new Map<string, BigGraphRowData>();

      const send = (m: HostToBigMessage) => (!disposed ? panel.webview.postMessage(m) : Promise.resolve(false));
      const reportError = (e: unknown) => send({ type: 'error', message: formatCliError(e) });

      const details = createDetailCache((id) => readDetails(cwd, id));

      const refresh = createRefreshQueue(async (isCurrent) => {
        if (disposed || !vscode.workspace.isTrusted) return;
        try {
          const effectiveRevset = revset.trim() === 'all()' ? 'all() | ::remote_bookmarks()' : revset;
          const raw = await jj([
            'log',
            '--no-graph',
            '-r',
            effectiveRevset,
            '-n',
            String(limit + 1),
            '-T',
            logTemplate,
          ]);
          if (!isCurrent() || disposed) return;
          if (lastRaw === raw) {
            await send({ type: 'refreshUnchanged' });
            return;
          }
          const parsed = parseBigGraphRows(raw);
          const truncated = parsed.length > limit;
          const rows = truncated ? parsed.slice(0, limit) : parsed;
          if (isCurrent() && !disposed) {
            visibleRows = new Map(rows.map((r) => [r.id, r]));
            if (pendingSquash && pendingSquash.ids.some((id) => !visibleRows.has(id))) {
              finishSquash(null);
              await send({ type: 'squashClear' });
            }
            if ((await send({ type: 'rows', rows: lanes(rows), truncated, limit })) && isCurrent() && !disposed) {
              lastRaw = raw;
            }
          }
        } catch (e) {
          if (isCurrent() && !disposed) {
            lastRaw = null;
            await reportError(e);
          }
        }
      });

      panelRefreshers.set(cwd, refresh);

      async function afterMutation() {
        details.clear();
        lastRaw = null;
        refreshAll(cwd, refresh);
        await refresh();
      }

      const confirmAbandon = (entries: AbandonEntry[]) =>
        new Promise<boolean>((resolve) => {
          if (disposed) {
            resolve(false);
            return;
          }
          pendingConfirm = resolve;
          void send({ type: 'abandonPreview', ids: entries.map((e) => e.id), count: entries.length });
        });

      function finishSquash(target: TargetSelection | null) {
        if (!pendingSquash) return;
        const { resolve } = pendingSquash;
        pendingSquash = null;
        resolve(target);
      }

      const pickTarget = (ids: string[], action: TargetAction) =>
        new Promise<TargetSelection | null>((resolve) => {
          if (disposed || ids.some((id) => !visibleRows.has(id) || isRootCommitId(id))) {
            resolve(null);
            return;
          }
          pendingSquash = { ids, action, resolve };
          void send({ type: 'squashStart', id: ids[0], ids, action });
        });

      const pickSquash = (id: string) => pickTarget([id], 'squash');

      function finishSquashConfirm(confirmed: boolean) {
        if (!pendingSquashConfirm) return;
        const resolve = pendingSquashConfirm;
        pendingSquashConfirm = null;
        resolve(confirmed);
      }

      const confirmSquash = (d: TargetConfirmPayload) =>
        new Promise<boolean>((resolve) => {
          if (disposed) {
            resolve(false);
            return;
          }
          pendingSquashConfirm = resolve;
          void send({ type: 'squashConfirmShow', ...d });
        });

      const settings = createSettings(jj, git);
      const configFiles = new Set<string>();

      async function openConfigFile(file: string) {
        await fs.mkdir(path.dirname(file), { recursive: true });
        try {
          const handle = await fs.open(file, 'wx');
          await handle.close();
        } catch (e: unknown) {
          if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        }
        if (!(await fs.stat(file)).isFile()) throw Error('Config path is not a file.');
        const uri = vscode.Uri.file(file);
        configFiles.add(uri.toString());
        const doc = await vscode.workspace.openTextDocument(uri);
        await vscode.window.showTextDocument(doc, { preview: false, viewColumn: vscode.ViewColumn.Active });
      }

      async function openConfig() {
        const scope = await vscode.window.showQuickPick(
          [
            { label: 'Repository Config', description: 'Only this repository', flag: '--repo' },
            { label: 'User Config', description: 'All JJ repositories', flag: '--user' },
          ],
          { title: 'JJ Config', placeHolder: 'Select configuration scope' },
        );
        if (!scope || disposed) return;
        const raw = (await jj(['--ignore-working-copy', 'config', 'path', scope.flag])).trim();
        const paths = raw.split(/\r?\n/).filter(Boolean);
        if (!paths.length || paths.some((p) => !path.isAbsolute(p))) {
          throw Error('JJ did not return a valid absolute config path.');
        }
        const selected =
          paths.length === 1 ? paths[0] : await vscode.window.showQuickPick(paths, { title: 'Select config file' });
        if (!selected || disposed) return;
        let stat;
        try {
          stat = await fs.stat(selected);
        } catch (e: unknown) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        }
        if (stat?.isDirectory()) {
          const entries = (await fs.readdir(selected, { withFileTypes: true }))
            .filter((e) => e.isFile() && e.name.endsWith('.toml'))
            .map((e) => path.join(selected, e.name))
            .sort();
          const chosen = await vscode.window.showQuickPick(
            [
              ...entries.map((file) => ({ label: path.basename(file), file })),
              { label: 'Create config.toml', file: path.join(selected, 'config.toml') },
            ],
            { title: 'Select config file' },
          );
          if (!chosen) return;
          await openConfigFile(chosen.file);
        } else {
          await openConfigFile(selected);
        }
      }

      const configSave = vscode.workspace.onDidSaveTextDocument((doc) => {
        if (configFiles.has(doc.uri.toString())) void refresh();
        else if (isWorkspaceFileUri(doc.uri)) {
          const rel = path.relative(cwd, doc.uri.fsPath);
          if (rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)) {
            void refresh();
          }
        }
      });

      const panelKey = randomBytes(16).toString('hex');

      async function handleMessage(m: BigToHostMessage) {
        if (disposed || !vscode.workspace.isTrusted) return;

        if (m.type === 'fetch') {
          if (actionBusy || pendingSquash || pendingConfirm || pendingSquashConfirm) return;
          actionBusy = true;
          void send({ type: 'fetchBusy', busy: true });
          try {
            if (await fetchBranches(cwd, { alive: () => !disposed })) await afterMutation();
          } catch (e) {
            vscode.window.showErrorMessage(`JJ Fetch: ${formatCliError(e)}`);
            await afterMutation();
          } finally {
            actionBusy = false;
            void send({ type: 'fetchBusy', busy: false });
          }
          return;
        }

        if (m.type === 'commitDetails' || m.type === 'detailFile') {
          if (!visibleRows.has(m.id) || actionBusy) return;
          try {
            const d = await details.get(m.id);
            if (m.type === 'detailFile') {
              const file = d.files[m.index];
              if (file) await openFileDiff(cwd, m.id, file);
            } else {
              void send({ type: 'commitDetails', id: m.id, token: m.token, details: d });
            }
          } catch (e) {
            if (m.type === 'commitDetails') {
              void send({ type: 'commitDetails', id: m.id, token: m.token, error: formatCliError(e) });
            } else {
              vscode.window.showErrorMessage(`JJ Graph: ${formatCliError(e)}`);
            }
          }
          return;
        }

        if (
          m.type === 'settingsRead' ||
          m.type === 'settingsIdentity' ||
          m.type === 'settingsRemote' ||
          m.type === 'config'
        ) {
          if (actionBusy) {
            void send({ type: 'settingsError', message: 'Another operation is running.' });
            return;
          }
          actionBusy = true;
          try {
            if (m.type === 'config') await openConfig();
            if (m.type === 'settingsIdentity') await repository.withWrite(cwd, () => settings.updateIdentity(m));
            if (m.type === 'settingsRemote') await repository.withWrite(cwd, () => settings.updateRemote(m));
            void send({ type: 'settingsData', data: await settings.read() });
            if (m.type === 'settingsIdentity' || m.type === 'settingsRemote') await afterMutation();
          } catch (e) {
            const msg = formatCliError(e);
            void send({ type: 'settingsError', message: msg });
            try {
              void send({ type: 'settingsData', data: await settings.read() });
              void send({ type: 'settingsError', message: msg });
            } catch {
              // Ignore secondary read failure.
            }
          } finally {
            actionBusy = false;
          }
          return;
        }

        if (m.type === 'squashConfirm') {
          finishSquashConfirm(m.confirm === true);
          return;
        }
        if (m.type === 'squashCancel') {
          finishSquash(null);
          return;
        }
        if (m.type === 'squashTarget') {
          if (!pendingSquash) return;
          const sources = pendingSquash.ids.map((id) => visibleRows.get(id));
          const target = visibleRows.get(m.id);
          if (
            sources.some((r) => !r) ||
            !target ||
            pendingSquash.ids.includes(target.id) ||
            (pendingSquash.action === 'squash' && isRootCommitId(target.id))
          ) {
            void send({ type: 'squashRetry' });
            return;
          }
          const relation = sources.some((r) => r!.parents.includes(target.id))
            ? 'Parent'
            : sources.some((r) => target.parents.includes(r!.id))
              ? 'Child'
              : 'Other';
          finishSquash({ rev: target.id, label: target.change || target.id.slice(0, 12), relation });
          return;
        }

        if (m.type === 'refresh') {
          if (typeof m.revset === 'string' && m.revset.trim()) revset = m.revset;
          lastRaw = null;
          await refresh();
          return;
        }

        if (m.type === 'loadMore') {
          if (actionBusy) return;
          limit = Math.min(MAX_LIMIT, limit + DEFAULT_LIMIT);
          lastRaw = null;
          await refresh();
          return;
        }

        if (m.type === 'abandonConfirm' && pendingConfirm) {
          const resolve = pendingConfirm;
          pendingConfirm = null;
          resolve(m.confirm === true);
          return;
        }

        if (m.type === 'history' && (m.action === 'undo' || m.action === 'redo')) {
          if (actionBusy) return;
          actionBusy = true;
          try {
            if ((await repository.withWrite(cwd, () => writeWithImmutable(jj, [m.action]))) !== null) {
              await afterMutation();
            }
          } catch (e) {
            vscode.window.showErrorMessage(`JJ Graph: ${formatCliError(e)}`);
          } finally {
            actionBusy = false;
          }
          return;
        }

        if (m.type === 'bookmarkAction') {
          if (actionBusy) return;
          actionBusy = true;
          try {
            if (
              await repository.withWrite(cwd, () => runBookmarkAction(jj, m.id, m.name, m.remote, m.action, git))
            ) {
              await afterMutation();
            }
          } catch (e) {
            vscode.window.showErrorMessage(`JJ Graph: ${formatCliError(e)}`);
          } finally {
            actionBusy = false;
          }
          return;
        }

        if (m.type === 'batch' || m.type === 'merge' || m.type === 'dragRebase') {
          const dragging = m.type === 'dragRebase';
          const clearDrag = () => {
            if (dragging) void send({ type: 'squashClear' });
          };
          if (actionBusy) {
            void send({ type: 'mergeClear' });
            clearDrag();
            return;
          }
          const ids = m.ids;
          const action = dragging ? (ids?.length === 1 ? 'rebaseTree' : 'rebase') : m.type === 'merge' ? 'merge' : m.action;
          if (
            !Array.isArray(ids) ||
            ids.length < 1 ||
            ids.length > 500 ||
            new Set(ids).size !== ids.length ||
            ids.some((id) => !visibleRows.has(id))
          ) {
            void send({ type: 'mergeClear' });
            clearDrag();
            return;
          }
          if (
            !['duplicate', 'squash', 'rebase', 'abandon', 'merge', 'compare', 'rebaseTree'].includes(action) ||
            (!dragging && action === 'rebaseTree')
          ) {
            clearDrag();
            return;
          }
          const dropTarget = dragging ? visibleRows.get(m.target) : undefined;
          if (dragging && (!dropTarget || ids.includes(dropTarget.id) || ids.some((id) => isRootCommitId(id)))) {
            clearDrag();
            return;
          }
          actionBusy = true;
          try {
            if (action === 'compare') {
              if (ids.length !== 2) throw Error('Select exactly two commits.');
              const ordered = [...visibleRows.keys()].filter((id) => ids.includes(id));
              await openCommitDiff(cwd, ordered[0], ordered[1]);
            } else if (
              await repository.withWrite(cwd, () =>
                runBatch(jj, ids, action, {
                  confirmAbandon,
                  pickTarget: dragging
                    ? async () => ({
                        rev: dropTarget!.id,
                        label: dropTarget!.change || dropTarget!.id.slice(0, 12),
                        relation: 'Drop target',
                      })
                    : pickTarget,
                  confirmTarget: confirmSquash,
                }),
              )
            ) {
              await afterMutation();
            }
          } catch (e) {
            vscode.window.showErrorMessage(`JJ Graph: ${formatCliError(e)}`);
          } finally {
            actionBusy = false;
            finishSquash(null);
            finishSquashConfirm(false);
            void send({ type: 'squashClear' });
            void send({ type: 'abandonClear' });
            void send({ type: 'mergeClear' });
          }
          return;
        }

        if (m.type === 'action') {
          if (actionBusy) return;
          actionBusy = true;
          try {
            if (m.action === 'describe') {
              await openDescribe(jj, m.id, cwd, async (write) => {
                if (actionBusy) throw Error('Another JJ operation is running. Save again when it finishes.');
                actionBusy = true;
                try {
                  await repository.withWrite(cwd, write);
                  details.clear();
                  refreshAll(cwd, refresh);
                  if (!disposed) {
                    lastRaw = null;
                    await refresh();
                  }
                } finally {
                  actionBusy = false;
                }
              });
            } else if (
              await repository.withWrite(cwd, () =>
                runAction(jj, m.id, m.action, confirmAbandon, pickSquash, confirmSquash),
              )
            ) {
              await afterMutation();
            }
          } catch (e) {
            vscode.window.showErrorMessage(`JJ Graph: ${formatCliError(e)}`);
          } finally {
            actionBusy = false;
            finishSquash(null);
            finishSquashConfirm(false);
            void send({ type: 'squashClear' });
            void send({ type: 'abandonClear' });
          }
          return;
        }

        if (m.type === 'copyChanges') {
          if (actionBusy || !Array.isArray(m.ids) || m.ids.length < 2 || m.ids.length > 500) return;
          const idSet = new Set(m.ids);
          if (idSet.size !== m.ids.length || [...idSet].some((id) => !visibleRows.has(id))) return;
          try {
            const ordered = [...visibleRows.keys()].filter((id) => idSet.has(id));
            const map = await readCommitFieldMap(jj, ordered, 'change_id');
            await vscode.env.clipboard.writeText(ordered.map((id) => (map.get(id) ?? '').trim()).filter(Boolean).join('\n'));
          } catch (e) {
            vscode.window.showErrorMessage(`JJ Graph: ${formatCliError(e)}`);
          }
          return;
        }

        if (m.type === 'openDiff') {
          if (actionBusy) return;
          try {
            await openCommitDiff(cwd, m.id);
          } catch (e) {
            vscode.window.showErrorMessage(`JJ Graph: ${formatCliError(e)}`);
          }
        }
      }

      const subscription = panel.webview.onDidReceiveMessage((m: BigToHostMessage) => void handleMessage(m));

      nativePanels.set(panelKey, async (name, ctx) => {
        if (disposed || !panel.active || actionBusy || pendingSquash || pendingConfirm || pendingSquashConfirm) return;
        let ids: unknown;
        try {
          ids = JSON.parse(String(ctx.jjBigIds ?? ''));
        } catch {
          return;
        }
        if (
          !Array.isArray(ids) ||
          !ids.length ||
          ids.length > 500 ||
          new Set(ids).size !== ids.length ||
          typeof ctx.jjBigClicked !== 'string' ||
          !ids.includes(ctx.jjBigClicked) ||
          ids.some((id) => typeof id !== 'string' || !visibleRows.has(id))
        ) {
          return;
        }
        const validIds = ids as string[];
        const id = ctx.jjBigClicked;

        if (ctx.webviewSection === 'jjBigBookmark') {
          const map: Record<string, string> = {
            refChild: 'child',
            refEdit: 'edit',
            refRename: 'rename',
            refPush: 'push',
            refTrack: 'track',
            refUntrack: 'untrack',
            refCopy: 'copy',
            refDelete: 'delete',
          };
          const action = map[name];
          const r = visibleRows.get(id);
          const remote = typeof ctx.jjBigRemoteName === 'string' && ctx.jjBigRemoteName ? ctx.jjBigRemoteName : null;
          const bookmark = ctx.jjBigBookmark;
          if (!r || !action || typeof bookmark !== 'string') return;
          if (
            remote
              ? !String(r.remotes || '').split(' ').includes(`${bookmark}@${remote}`)
              : !String(r.bookmarks || '').split(' ').includes(bookmark)
          ) {
            return;
          }
          if ((remote && (action === 'rename' || action === 'push')) || (!remote && (action === 'track' || action === 'untrack'))) {
            return;
          }
          return handleMessage({ type: 'bookmarkAction', id, name: bookmark, remote, action });
        }

        if (ctx.webviewSection !== 'jjBigCommit') return;
        if (name === 'evolution' && validIds.length === 1) {
          await vscode.commands.executeCommand('jjGraphStudio.history.evolution', cwd, id);
          return;
        }
        if (name === 'openDiff' && validIds.length === 1) return handleMessage({ type: 'openDiff', id });
        if (name === 'copyMany' && validIds.length > 1) return handleMessage({ type: 'copyChanges', ids: validIds });
        if (name === 'compare' && validIds.length === 2) {
          return handleMessage({ type: 'batch', action: 'compare', ids: validIds });
        }
        if (name === 'rebase' || (validIds.length > 1 && ['squash', 'duplicate', 'abandon'].includes(name))) {
          return handleMessage({ type: 'batch', action: name, ids: validIds });
        }
        if (
          validIds.length === 1 &&
          ['describe', 'edit', 'child', 'before', 'after', 'squash', 'duplicate', 'copy', 'bookmark', 'abandon'].includes(
            name,
          )
        ) {
          return handleMessage({ type: 'action', id, action: name });
        }
      });

      const jjWatcher = createJjWatcher(vscode, cwd, () => {
        if (!repository.isWriting(cwd)) void refresh();
      });

      const viewStateSub = panel.onDidChangeViewState((e) => {
        if (e.webviewPanel.active) void refresh();
      });

      panel.onDidDispose(() => {
        panels.delete(cwd);
        panelRefreshers.delete(cwd);
        nativePanels.delete(panelKey);
        disposed = true;
        finishSquash(null);
        finishSquashConfirm(false);
        if (pendingConfirm) {
          pendingConfirm(false);
          pendingConfirm = null;
        }
        jjWatcher.dispose();
        viewStateSub.dispose();
        configSave.dispose();
        subscription.dispose();
      });

      panel.webview.html = bigGraphHtml(panel.webview, context.extensionUri, panelKey);
    }),
  );

  return {
    refreshOthers(origin?: unknown) {
      for (const refresh of panelRefreshers.values()) {
        if (refresh !== origin) void refresh();
      }
    },
  };
}
