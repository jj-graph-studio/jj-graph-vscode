import fs from 'node:fs/promises';
import path from 'node:path';
import * as vscode from 'vscode';
import { writeWithImmutable } from './actions';
import { changedKeys, decorationSpec, labels } from './decorations';
import type { OpenDescribeFn } from './describe';
import { openCommitDiff, openFileDiff, safePath } from './diff';
import {
  formatCliError,
  hasDirtyRepoFiles,
  isCommitId,
  isWorkspaceFileUri,
  runJj,
} from './jjClient';
import { createQuickDiff, type QuickDiffModel } from './quickDiff';
import { createJjWatcher, hasJjDirectory, repository } from './repository';
import type { CommitDetails, FileEntry, FileStatus } from './shared/messages';

const jj = (root: string, args: readonly string[], interactive = false) =>
  runJj(root, args, { interactive });

const entriesTemplate =
  'status_char ++ "\\x1f" ++ if(status_char == "A", "", source.path()) ++ "\\x1f" ++ if(status_char == "D", "", target.path()) ++ "\\x1e"';

export function parseEntries(raw: string): FileEntry[] {
  return raw
    .split('\x1e')
    .filter(Boolean)
    .map((line) => {
      const [status, before, after, ...rest] = line.split('\x1f');
      if (rest.length || !['M', 'A', 'D', 'C', 'R'].includes(status) || !(before || after)) {
        throw Error('Unexpected JJ diff entry');
      }
      return { status: status as FileStatus, before, after };
    });
}

export async function readEntries(root: string, id: string): Promise<FileEntry[]> {
  if (!isCommitId(id)) throw Error('Invalid revision');
  return parseEntries(await jj(root, ['--ignore-working-copy', 'diff', '-r', id, '-T', entriesTemplate]));
}

export async function readConflicts(
  root: string,
  id: string,
  knownConflict?: boolean,
): Promise<string[]> {
  if (!isCommitId(id)) throw Error('Invalid revision');
  const flag =
    typeof knownConflict === 'boolean'
      ? knownConflict
        ? '1'
        : '0'
      : (await jj(root, ['--ignore-working-copy', 'log', '--no-graph', '-r', id, '-T', 'if(conflict, "1", "0")'])).trim();
  if (flag === '0') return [];
  if (flag !== '1') throw Error('Could not read conflict state.');
  const raw = await jj(root, ['--ignore-working-copy', 'file', 'list', '-r', id, '-T', 'if(conflict, path ++ "\\x1e", "")']);
  const paths = [...new Set(raw.split('\x1e').filter(Boolean))];
  if (!paths.length) throw Error('JJ reports conflicts but file list returned no conflict paths.');
  paths.forEach((p) => safePath(root, p));
  return paths;
}

export function combineConflicts(entries: readonly FileEntry[], conflicts: readonly string[]): FileEntry[] {
  const paths = new Set(conflicts);
  const result = entries.map((entry) => ({ ...entry, conflict: paths.has(entry.after || entry.before) }));
  const present = new Set(result.map((e) => e.after || e.before));
  for (const p of paths) {
    if (!present.has(p)) result.push({ status: 'M', before: p, after: p, conflict: true, inherited: true });
  }
  return result;
}

export async function readWorkingEntries(root: string, id: string): Promise<FileEntry[]> {
  return combineConflicts(await readEntries(root, id), await readConflicts(root, id));
}

export interface DisplayEntriesResult {
  entries: FileEntry[];
  error: string | null;
}

export async function readDisplayEntries(
  root: string,
  id: string,
  knownConflict?: boolean,
): Promise<DisplayEntriesResult> {
  const entries = await readEntries(root, id);
  try {
    return { entries: combineConflicts(entries, await readConflicts(root, id, knownConflict)), error: null };
  } catch (e) {
    return {
      entries: entries.map((entry) => ({ ...entry, conflictUnknown: true })),
      error: formatCliError(e),
    };
  }
}

const infoTemplate =
  'commit_id ++ "\\x1f" ++ change_id ++ "\\x1f" ++ parents.map(|p| p.commit_id()).join(" ") ++ "\\x1f" ++ author.name() ++ "\\x1f" ++ author.email() ++ "\\x1f" ++ author.timestamp().format("%Y-%m-%d %H:%M:%S %:z") ++ "\\x1f" ++ committer.name() ++ "\\x1f" ++ committer.timestamp().format("%Y-%m-%d %H:%M:%S %:z") ++ "\\x1f" ++ local_bookmarks.map(|b| b.name()).join(" ") ++ "\\x1f" ++ remote_bookmarks.map(|b| b.name() ++ "@" ++ b.remote()).join(" ") ++ "\\x1f" ++ description';

export async function readDetails(cwd: string, id: string): Promise<CommitDetails> {
  if (!isCommitId(id)) throw Error('Invalid revision');
  const root = await repository.root(cwd);
  const [raw, files] = await Promise.all([
    jj(root, ['--ignore-working-copy', 'log', '--no-graph', '-r', id, '-T', infoTemplate]),
    readEntries(root, id),
  ]);
  const [commit, change, parents, author, email, date, committer, committerDate, bookmarks, remotes, ...description] =
    raw.split('\x1f');
  if (commit !== id) throw Error('Revision changed.');
  let stats: { added: number; removed: number } | null = null;
  if (files.length <= 200) {
    try {
      const statTemplate =
        'diff.stat().files().map(|f| f.path() ++ "\\x1f" ++ f.lines_added() ++ "\\x1f" ++ f.lines_removed() ++ "\\x1e").join("")';
      const rawStats = await runJj(
        root,
        ['--ignore-working-copy', 'log', '--no-graph', '-r', id, '-T', statTemplate],
        { timeout: 5_000 },
      );
      const map = new Map(
        rawStats
          .split('\x1e')
          .filter(Boolean)
          .map((line) => {
            const [p, a, d] = line.split('\x1f');
            return [p, { added: Number(a), removed: Number(d) }] as const;
          }),
      );
      if (
        files.every((f) => {
          const s = map.get(f.after || f.before);
          return s !== undefined && Number.isFinite(s.added) && Number.isFinite(s.removed);
        })
      ) {
        for (const file of files) Object.assign(file, map.get(file.after || file.before));
        stats = {
          added: files.reduce((n, f) => n + (f.added ?? 0), 0),
          removed: files.reduce((n, f) => n + (f.removed ?? 0), 0),
        };
      }
    } catch {
      // Older JJ versions or slow binary-heavy commits: show changed files without line counts.
    }
  }
  return {
    id,
    change,
    parents: (parents || '').split(' ').filter(Boolean),
    author,
    email,
    date,
    committer,
    committerDate,
    bookmarks: (bookmarks || '').split(' ').filter(Boolean),
    remotes: (remotes || '').split(' ').filter((r) => r && !r.endsWith('@git')),
    description: description.join('\x1f'),
    files,
    stats,
  };
}

export function fileArgs(entry: Pick<FileEntry, 'status' | 'before' | 'after'>): string[] {
  // A copy changes only the destination; a rename changes both paths.
  const paths = entry.status === 'C' ? [entry.after] : [...new Set([entry.before, entry.after].filter(Boolean))];
  return paths.map((p) => `file:${JSON.stringify(p)}`);
}

export function discardAllFiles(root: string, entries: readonly FileEntry[]): { count: number; args: string[] } {
  if (entries.some((e) => e.conflictUnknown)) {
    throw Error('Conflict status unavailable. Refresh before discarding changes.');
  }
  const conflicts = entries.filter((e) => e.conflict).flatMap((e) => [e.before, e.after].filter(Boolean));
  const ordinary = entries.filter((e) => !e.conflict);
  const paths = [
    ...new Set(ordinary.flatMap((e) => (e.status === 'C' ? [e.after] : [e.before, e.after].filter(Boolean)))),
  ];
  for (const p of paths) {
    safePath(root, p);
    if (conflicts.some((c) => p === c || p.startsWith(`${c}/`) || c.startsWith(`${p}/`))) {
      throw Error('A changed path overlaps a conflict. Resolve the conflict before discarding all changes.');
    }
  }
  return { count: ordinary.length, args: paths.map((p) => `file:${JSON.stringify(p)}`) };
}

export interface ComposerSnapshot {
  id: string;
  change: string;
  conflict: boolean;
  parents: string[];
  description: string;
}

export async function readComposer(root: string, ignoreWorkingCopy = false): Promise<ComposerSnapshot> {
  const raw = await jj(root, [
    ...(ignoreWorkingCopy ? ['--ignore-working-copy'] : []),
    'log',
    '--no-graph',
    '-r',
    '@',
    '-T',
    'commit_id ++ "\\x1f" ++ change_id ++ "\\x1f" ++ if(conflict, "1", "0") ++ "\\x1f" ++ parents.map(|p| p.commit_id()).join(" ") ++ "\\x1f" ++ description',
  ]);
  const [id, change, conflict, parentList, ...desc] = raw.split('\x1f');
  const parents = (parentList || '').split(' ').filter(Boolean);
  if (!parents.every(isCommitId)) throw Error('Could not identify working-copy parents.');
  if (!isCommitId(id) || !change || (conflict !== '0' && conflict !== '1')) {
    throw Error('Could not identify working copy.');
  }
  return { id, change, conflict: conflict === '1', parents, description: desc.join('\x1f') };
}

export async function commitWorkingCopy(
  cwd: string,
  expected: ComposerSnapshot,
  message: string,
): Promise<boolean> {
  if (!vscode.workspace.isTrusted || !expected || !isCommitId(expected.id) || typeof message !== 'string' || !message.trim()) {
    throw Error('Enter a description for the current change first.');
  }
  const root = (await jj(cwd, ['root'])).trim();
  if (!path.isAbsolute(root)) throw Error('Invalid repository root.');
  const verify = async () => {
    const current = await readComposer(root);
    if (current.id !== expected.id || current.change !== expected.change || current.description !== expected.description) {
      throw Error('Working copy or description changed. Refresh and retry.');
    }
    if (hasDirtyRepoFiles(vscode, root)) throw Error('Save all files in this repository first.');
    if (current.conflict) throw Error('Resolve conflicts before committing.');
  };
  await verify();
  return (await writeWithImmutable((a) => jj(root, a), ['commit', '-m', message], verify)) !== null;
}

export function firstLine(description: string): string {
  return description.split(/\r?\n/, 1)[0];
}

export function replaceTitle(description: string, title: string): string {
  if (/[\r\n]/.test(title)) {
    throw Error('Enter only the first line here. Use Edit Description for multiline text.');
  }
  const index = description.search(/\r?\n/);
  return title + (index < 0 ? '' : description.slice(index));
}

export function descriptionPreview(description: string): string {
  const title = firstLine(description);
  const chars = Array.from(title);
  const hasBody = description.slice(title.length).trim().length > 0;
  const truncated = chars.length > 60;
  return (chars.slice(0, 60).join('') || '(empty title)') + (hasBody || truncated ? ' ...' : '');
}

interface ScmModel {
  root: string;
  folderUri: vscode.Uri;
  scm: vscode.SourceControl;
  group: vscode.SourceControlResourceGroup;
  conflicts: vscode.SourceControlResourceGroup;
  quickDiff: QuickDiffModel;
  watcher: vscode.Disposable;
  entries: Map<string, FileEntry>;
  explorerEntries: Map<string, FileEntry>;
  id: string | null;
  snapshot: ComposerSnapshot | null;
  drafts: Map<string, string>;
  working: boolean;
  entryKey?: string;
  lastError?: string | null;
  displayCache?: { id: string; at: number; result: DisplayEntriesResult } | null;
}

export function syncDescriptionInput(
  m: Pick<ScmModel, 'snapshot' | 'scm' | 'drafts'>,
  snapshot: ComposerSnapshot,
): void {
  const previous = m.snapshot;
  const box = m.scm.inputBox;
  const same = previous?.change === snapshot.change;
  const wasEditable = !!previous && !previous.description.trim();
  const editable = !snapshot.description.trim();
  if (wasEditable && (!same || !editable)) {
    if (box.value) m.drafts.set(previous.change, box.value);
    else m.drafts.delete(previous.change);
    while (m.drafts.size > 100) {
      const oldest = m.drafts.keys().next().value;
      if (oldest !== undefined) m.drafts.delete(oldest);
    }
  }
  if (editable) {
    if (!same || !wasEditable) box.value = m.drafts.get(snapshot.change) ?? '';
    if (!box.enabled) box.enabled = true;
    if (box.placeholder !== 'Description (Ctrl+Enter to Commit)') {
      box.placeholder = 'Description (Ctrl+Enter to Commit)';
    }
  } else {
    if (box.enabled) box.enabled = false;
    const preview = descriptionPreview(snapshot.description);
    if (box.value !== preview) box.value = preview;
    if (box.placeholder !== 'Use Edit Description to modify the saved description') {
      box.placeholder = 'Use Edit Description to modify the saved description';
    }
  }
}

// The commit ID includes its tree and parents. Refresh occasionally even for
// an unchanged ID so repository/config changes cannot keep an old diff forever.
export async function displayEntriesFor(
  model: Pick<ScmModel, 'root' | 'displayCache'>,
  snapshot: Pick<ComposerSnapshot, 'id' | 'conflict'>,
  load: typeof readDisplayEntries = readDisplayEntries,
  now: () => number = Date.now,
): Promise<DisplayEntriesResult> {
  const cached = model.displayCache;
  if (cached?.id === snapshot.id && now() - cached.at < 30_000) return cached.result;
  const result = await load(model.root, snapshot.id, snapshot.conflict);
  model.displayCache = result.error ? null : { id: snapshot.id, at: now(), result };
  return result;
}

export function trackingArgs(kind: 'track' | 'untrack', p: string, includeIgnored = false): string[] {
  if (
    (kind !== 'track' && kind !== 'untrack') ||
    typeof p !== 'string' ||
    !p ||
    p.split('/').some((part) => part === '.jj' || part === '.git')
  ) {
    throw Error('Invalid file tracking action.');
  }
  return ['file', kind, ...(kind === 'track' && includeIgnored ? ['--include-ignored'] : []), '--', `file:${JSON.stringify(p)}`];
}

async function checkTrackingFile(root: string, p: string): Promise<void> {
  const file = safePath(root, p);
  trackingArgs('track', p);
  const parent = await fs.realpath(path.dirname(file));
  const realRoot = await fs.realpath(root);
  const expected = path.resolve(realRoot, path.dirname(p));
  if (parent !== expected) throw Error('Cannot change tracking through a symlinked parent directory.');
  const st = await fs.lstat(file);
  if (!st.isFile() && !st.isSymbolicLink()) throw Error('Select an existing individual file.');
}

async function isTracked(root: string, p: string): Promise<boolean> {
  const raw = await jj(root, ['--ignore-working-copy', 'file', 'list', '-r', '@', '-T', 'path ++ "\\x1e"', '--', `file:${JSON.stringify(p)}`]);
  return raw.split('\x1e').includes(p);
}

export interface TrackingOps {
  tracked: () => Promise<boolean>;
  write: (args: readonly string[], verify: () => Promise<void>) => Promise<string | null>;
  confirmIgnored: () => Promise<boolean>;
  verify: () => Promise<void>;
}

// Tracking is deliberately separate from restore/squash. Never modify ignore
// rules or delete a working-copy file on behalf of the user.
export async function changeTracking(
  kind: 'track' | 'untrack',
  p: string,
  { tracked, write, confirmIgnored, verify }: TrackingOps,
): Promise<{ changed: boolean; already?: boolean }> {
  const desired = kind === 'track';
  const args = trackingArgs(kind, p);
  await verify();
  if ((await tracked()) === desired) return { changed: false, already: true };
  let result: string | null;
  try {
    result = await write(args, verify);
  } catch (e) {
    if (!desired) {
      throw Error(
        `${formatCliError(e)}\nJJ requires the file to be ignored or excluded from snapshot.auto-track before untracking. No ignore rules were changed.`,
      );
    }
    throw e;
  }
  if (result === null) return { changed: false };
  if ((await tracked()) === desired) return { changed: true };
  if (!desired) throw Error('JJ still tracks this file. Check ignore rules and snapshot.auto-track.');
  if (!(await confirmIgnored())) return { changed: false };
  await verify();
  result = await write(trackingArgs(kind, p, true), verify);
  if (result === null) return { changed: false };
  if (!(await tracked())) throw Error('JJ did not track this file.');
  return { changed: true };
}

export function registerScm(
  context: vscode.ExtensionContext,
  onChanged: (root: string) => void = () => {},
  openDescribe?: OpenDescribeFn,
): () => void {
  const models = new Map<string, ScmModel>();
  let disposed = false;
  let busy = false;
  let queued = false;
  let generation = 0;

  const quickDiff = createQuickDiff(vscode, context, { jj, safePath });
  const scheme = 'jj-graph-scm';
  const changed = new vscode.EventEmitter<vscode.Uri | vscode.Uri[] | undefined>();
  const output = vscode.window.createOutputChannel('JJ Graph SCM');
  context.subscriptions.push(output);

  function report(m: ScmModel, error: string | null) {
    if (m.lastError !== error) {
      m.lastError = error;
      if (error) output.appendLine(`[${m.root}] ${error}`);
    }
  }

  const explorerEnabled = () =>
    vscode.workspace.getConfiguration('jjGraphStudio').get<boolean>('explorerDecorations', true);

  const decorationProvider: vscode.FileDecorationProvider = {
    onDidChangeFileDecorations: changed.event,
    provideFileDecoration(uri) {
      if (!vscode.workspace.isTrusted) return undefined;
      const explorer = isWorkspaceFileUri(uri);
      if (uri.scheme !== scheme && (!explorer || !explorerEnabled())) return undefined;
      for (const m of models.values()) {
        const entry = (explorer ? m.explorerEntries : m.entries).get(uri.toString());
        const spec = decorationSpec(entry, explorer);
        if (spec) return { ...spec, color: new vscode.ThemeColor(spec.color) };
      }
      return undefined;
    },
  };

  context.subscriptions.push(
    changed,
    vscode.window.registerFileDecorationProvider(decorationProvider),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('jjGraphStudio.explorerDecorations')) changed.fire(undefined);
    }),
  );

  const clearExplorer = (m: ScmModel) => {
    const uris = [...m.explorerEntries.keys()].map((s) => vscode.Uri.parse(s));
    m.explorerEntries.clear();
    if (uris.length) changed.fire(uris);
  };

  const disposeModel = (m: ScmModel) => {
    const uris = [...m.entries.keys(), ...m.explorerEntries.keys()].map((s) => vscode.Uri.parse(s));
    m.entries.clear();
    m.explorerEntries.clear();
    m.watcher.dispose();
    quickDiff.remove(m.quickDiff);
    m.scm.dispose();
    if (uris.length) changed.fire(uris);
  };

  async function refresh(): Promise<void> {
    if (disposed || !vscode.workspace.isTrusted) return;
    if (busy) {
      queued = true;
      return;
    }
    busy = true;
    const revision = generation;
    try {
      const roots = new Set<string>();
      for (const folder of vscode.workspace.workspaceFolders || []) {
        if (!isWorkspaceFileUri(folder.uri)) continue;
        // Skip spawning `jj root` repeatedly for non-JJ workspace folders.
        if (!(await hasJjDirectory(folder.uri.fsPath))) continue;
        let root: string;
        try {
          root = await repository.root(folder.uri.fsPath);
          if (!path.isAbsolute(root)) continue;
        } catch {
          continue;
        }
        if (roots.has(root)) continue;
        roots.add(root);
        let m = models.get(root);
        if (!m) {
          const rootUri =
            folder.uri.scheme === 'vscode-remote'
              ? vscode.Uri.file(root).with({ scheme: folder.uri.scheme, authority: folder.uri.authority })
              : vscode.Uri.file(root);
          const scm = vscode.scm.createSourceControl('jjGraphStudio', 'JJ Graph', rootUri);
          scm.inputBox.visible = true;
          scm.inputBox.enabled = false;
          scm.inputBox.placeholder = 'Description';
          scm.acceptInputCommand = { command: 'jjGraphStudio.scm.commit', title: 'Commit', arguments: [root] };
          const conflicts = scm.createResourceGroup('conflicts', 'Conflicts');
          conflicts.hideWhenEmpty = true;
          const group = scm.createResourceGroup('changes', 'Changes');
          group.hideWhenEmpty = false;
          const watcher = createJjWatcher(vscode, root, () => {
            if (!repository.isWriting(root)) void refresh();
          });
          m = {
            root,
            folderUri: folder.uri,
            scm,
            group,
            conflicts,
            quickDiff: quickDiff.attach(root, folder.uri, scm),
            watcher,
            entries: new Map(),
            explorerEntries: new Map(),
            id: null,
            snapshot: null,
            drafts: new Map(),
            working: false,
          };
          models.set(root, m);
        }
        if (m.working || repository.isWriting(root)) continue;
        try {
          const snapshot = await readComposer(root);
          const id = snapshot.id;
          const result = await displayEntriesFor(m, snapshot);
          const entries = result.entries;
          if (m.working || disposed || revision !== generation) continue;
          report(m, result.error);
          const label = result.error ? 'Changes (conflict check failed)' : 'Changes';
          if (m.group.label !== label) m.group.label = label;
          const entryKey = JSON.stringify(entries);
          syncDescriptionInput(m, snapshot);
          m.snapshot = snapshot;
          m.id = id;
          quickDiff.update(m.quickDiff, snapshot, entries);
          if (m.entryKey === entryKey && m.explorerEntries.size === m.entries.size) continue;
          const next = new Map<string, FileEntry>();
          const nextExplorer = new Map<string, FileEntry>();
          const states: vscode.SourceControlResourceState[] = [];
          const conflictStates: vscode.SourceControlResourceState[] = [];
          for (const entry of entries) {
            const realUri = vscode.Uri.file(safePath(root, entry.after || entry.before));
            const explorerUri =
              folder.uri.scheme === 'vscode-remote'
                ? realUri.with({ scheme: folder.uri.scheme, authority: folder.uri.authority })
                : realUri;
            const uri = realUri.with({ scheme });
            nextExplorer.set(explorerUri.toString(), entry);
            const state: vscode.SourceControlResourceState = {
              resourceUri: uri,
              contextValue: entry.conflictUnknown
                ? 'jjUnknownFile'
                : entry.conflict
                  ? 'jjConflictFile'
                  : entry.status === 'D'
                    ? 'jjDeletedFile'
                    : 'jjWorkingFile',
              command: {
                command: entry.conflict ? 'jjGraphStudio.scm.resolve' : 'jjGraphStudio.scm.diff',
                title: entry.conflict ? 'Resolve in Merge Editor' : 'Open Changes',
                arguments: [uri],
              },
              decorations: {
                tooltip: entry.conflict ? 'Unresolved conflict' : labels[entry.status],
                strikeThrough: !entry.conflict && entry.status === 'D',
              },
            };
            next.set(uri.toString(), entry);
            (entry.conflict ? conflictStates : states).push(state);
          }
          const dirty = [...changedKeys(m.entries, next), ...changedKeys(m.explorerEntries, nextExplorer)].map((k) =>
            vscode.Uri.parse(k),
          );
          m.entryKey = entryKey;
          m.entries = next;
          m.explorerEntries = nextExplorer;
          m.conflicts.resourceStates = conflictStates;
          m.group.resourceStates = states;
          m.scm.count = states.length + conflictStates.length;
          if (dirty.length) changed.fire(dirty);
        } catch (e) {
          if (revision === generation && !m.working && !disposed) {
            m.id = null;
            m.displayCache = null;
            quickDiff.update(m.quickDiff, null, []);
            clearExplorer(m);
            repository.invalidate(folder.uri.fsPath);
            m.scm.inputBox.enabled = false;
            report(m, formatCliError(e));
            m.group.label = 'Changes (refresh failed)';
          }
        }
      }
      for (const [root, m] of models) {
        if (revision === generation && !roots.has(root) && !m.working) {
          disposeModel(m);
          models.delete(root);
        }
      }
    } finally {
      busy = false;
      if (queued && !disposed) {
        queued = false;
        void refresh();
      }
    }
  }

  function locate(arg: unknown): { m: ScmModel; entry: FileEntry; uri: vscode.Uri } | null {
    const uri = (arg as { resourceUri?: vscode.Uri } | undefined)?.resourceUri ?? (arg as vscode.Uri | undefined);
    if (!uri || typeof uri.toString !== 'function') return null;
    for (const m of models.values()) {
      const entry = m.entries.get(uri.toString());
      if (entry) {
        return { m, entry, uri: vscode.Uri.file(safePath(m.root, entry.after || entry.before)) };
      }
    }
    return null;
  }

  async function tracking(kind: 'track' | 'untrack', arg: unknown) {
    if (!vscode.workspace.isTrusted) return;
    const found = locate(arg);
    const input = (arg as { resourceUri?: vscode.Uri } | undefined)?.resourceUri ?? (arg as vscode.Uri | undefined);
    let root: string;
    let p: string;
    let model: ScmModel | undefined;
    let release: (() => void) | undefined;
    let locked = false;

    try {
      if (found) {
        if (kind !== 'untrack' || found.entry.conflict || found.entry.conflictUnknown || !found.entry.after) return;
        root = found.m.root;
        model = found.m;
        p = found.entry.after;
      } else {
        if (!isWorkspaceFileUri(input) || !input || !vscode.workspace.getWorkspaceFolder(input)) return;
        root = await repository.root(path.dirname(input.fsPath), true);
        const parent = await fs.realpath(path.dirname(input.fsPath));
        p = path.relative(root, path.join(parent, path.basename(input.fsPath))).split(path.sep).join('/');
        if (
          path.resolve(input.fsPath) !== path.join(root, p) &&
          path.resolve(input.fsPath) !== path.join(parent, path.basename(input.fsPath))
        ) {
          throw Error('Invalid file path.');
        }
        model = models.get(root);
      }
      if (model?.working) return;
      if (model) {
        model.working = true;
        locked = true;
      }
      release = await repository.acquire(root);
      const checkDirty = () => {
        if (hasDirtyRepoFiles(vscode, root)) {
          throw Error('Save or close unsaved files in this repository first.');
        }
      };
      await checkTrackingFile(root, p);
      checkDirty();
      const snapshot = await readComposer(root);
      const id = snapshot.id;
      if (found && found.m.id !== id) throw Error('Working copy changed. Refresh and retry.');
      const verify = async () => {
        await checkTrackingFile(root, p);
        checkDirty();
        if ((await jj(root, ['log', '--no-graph', '-r', '@', '-T', 'commit_id'])).trim() !== id) {
          throw Error('Working copy changed. Refresh and retry.');
        }
        if ((await readConflicts(root, id)).includes(p)) {
          throw Error('Resolve this file’s conflict before changing tracking.');
        }
        if (found) {
          const fresh = await readWorkingEntries(root, id);
          if (!fresh.some((e) => JSON.stringify(e) === JSON.stringify(found.entry))) {
            throw Error('File change is stale. Refresh and retry.');
          }
        }
      };
      const result = await changeTracking(kind, p, {
        tracked: () => isTracked(root, p),
        write: (args, check) => writeWithImmutable((a) => jj(root, a), args, check),
        verify,
        confirmIgnored: async () =>
          (await vscode.window.showWarningMessage(
            `Track ignored or oversized file ${path.basename(p)}?`,
            {
              modal: true,
              detail:
                'JJ did not track the file normally. Explicitly including ignored files may add secrets or large files to version history. Continue only if intended.',
            },
            'Track Anyway',
          )) === 'Track Anyway',
      });
      if (result.already) {
        vscode.window.showInformationMessage(`This file is already ${kind === 'track' ? 'tracked' : 'untracked'} by JJ.`);
      }
      if (result.changed) {
        if (model) model.displayCache = null;
        onChanged(root);
      }
    } catch (e) {
      vscode.window.showErrorMessage(`JJ Changes: ${formatCliError(e)}`);
    } finally {
      release?.();
      if (locked && model) model.working = false;
      void refresh();
    }
  }

  async function command(kind: 'open' | 'diff' | 'discard' | 'before' | 'after' | 'resolve', arg: unknown) {
    const found = locate(arg);
    if (!found) return;
    const { m, entry, uri } = found;
    const id = m.id;
    if (m.working || !id || !vscode.workspace.isTrusted) return;
    if (entry.conflictUnknown) {
      vscode.window.showWarningMessage('JJ conflict status unavailable. See JJ Graph SCM output.');
      return;
    }
    m.working = true;
    let release: (() => void) | undefined;
    try {
      if ((kind !== 'open' && kind !== 'diff') || (kind === 'diff' && entry.conflict)) {
        release = await repository.acquire(m.root);
      }
      const verify = async () => {
        if ((await jj(m.root, ['log', '--no-graph', '-r', '@', '-T', 'commit_id'])).trim() !== id) {
          throw Error('Working copy changed. Refresh and retry.');
        }
        const fresh = await readWorkingEntries(m.root, id);
        if (!fresh.some((e) => JSON.stringify(e) === JSON.stringify(entry))) {
          throw Error('File change is stale. Refresh and retry.');
        }
        if (kind !== 'open' && kind !== 'diff' && hasDirtyRepoFiles(vscode, m.root)) {
          throw Error('Save or close unsaved files in this repository first.');
        }
      };
      await verify();
      if (kind === 'open') {
        if (entry.after) await vscode.window.showTextDocument(uri, { preview: true });
        else await openFileDiff(m.root, id, entry);
        return;
      }
      if (kind === 'diff' && !entry.conflict) {
        await openFileDiff(m.root, id, entry);
        return;
      }
      if (kind === 'resolve' || (kind === 'diff' && entry.conflict)) {
        if (!entry.conflict) throw Error('This file no longer has a conflict.');
        await verify();
        const p = entry.after || entry.before;
        safePath(m.root, p);
        const args = ['resolve', '-r', id, '--tool', 'vscode', '--', `file:${JSON.stringify(p)}`];
        if ((await writeWithImmutable((a) => jj(m.root, a, true), args, verify)) !== null) onChanged(m.root);
        return;
      }
      if (entry.conflict && (kind === 'before' || kind === 'after')) {
        throw Error('Resolve this file before moving its changes.');
      }
      const file = entry.after || entry.before;
      for (const p of [entry.before, entry.after].filter(Boolean)) safePath(m.root, p);
      const label = kind === 'discard' ? 'Discard' : kind === 'before' ? 'Move Before' : 'Move After';
      const detail =
        kind === 'discard'
          ? 'Restore only this file to its merged-parent state.'
          : kind === 'before'
            ? 'Move only this file’s changes into a new change immediately before the working copy.'
            : 'Move only this file’s changes into a new change immediately after the working copy.';
      if (
        kind === 'discard' &&
        (await vscode.window.showWarningMessage(`${label} ${path.basename(file)}?`, { modal: true, detail }, label)) !==
          label
      ) {
        return;
      }
      await verify();
      const args =
        kind === 'discard'
          ? ['restore', '--changes-in', id, '--', ...fileArgs(entry)]
          : ['squash', '--from', id, kind === 'before' ? '--insert-before' : '--insert-after', id, '--keep-emptied', '-m', '', '--', ...fileArgs(entry)];
      if ((await writeWithImmutable((a) => jj(m.root, a), args, verify)) !== null) onChanged(m.root);
    } catch (e) {
      vscode.window.showErrorMessage(`JJ Changes: ${formatCliError(e)}`);
    } finally {
      release?.();
      m.working = false;
      void refresh();
    }
  }

  async function chooseModel(arg: unknown, title: string): Promise<ScmModel | null> {
    let m = typeof arg === 'string' ? models.get(arg) : [...models.values()].find((item) => item.scm === arg);
    if (!m) {
      const available = [...models.values()].filter((item) => item.id && !item.working);
      if (available.length === 1) m = available[0];
      else if (available.length > 1) {
        m = (
          await vscode.window.showQuickPick(
            available.map((item) => ({ label: path.basename(item.root), description: item.root, m: item })),
            { title },
          )
        )?.m;
      }
    }
    return m && m.id && m.snapshot && !m.working && vscode.workspace.isTrusted ? m : null;
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('jjGraphStudio.scm.commit', async (arg) => {
      const m = await chooseModel(arg, 'Commit JJ Working Copy');
      if (!m || !m.snapshot) return;
      const expected = m.snapshot;
      const hasDescription = !!expected.description.trim();
      const title = m.scm.inputBox.value;
      if (!hasDescription && !title.trim()) {
        vscode.window.showInformationMessage('Enter a description first.');
        return;
      }
      m.working = true;
      let release: (() => void) | undefined;
      try {
        release = await repository.acquire(m.root);
        // Existing descriptions are committed exactly as saved. A preview is never
        // used as commit text, even if the input value is altered programmatically.
        const message = hasDescription ? expected.description : replaceTitle('', title);
        if (!hasDescription && m.scm.inputBox.value !== title) throw Error('Description input changed. Retry.');
        if (vscode.workspace.textDocuments.some((d) => d.isDirty && d.uri.scheme === 'jj-graph-describe')) {
          throw Error('Save or close unsaved Description editors before committing.');
        }
        if (await commitWorkingCopy(m.root, expected, message)) {
          m.drafts.delete(expected.change);
          m.scm.inputBox.enabled = false;
          m.scm.inputBox.value = '';
          m.snapshot = null;
          onChanged(m.root);
        }
      } catch (e) {
        vscode.window.showErrorMessage(`JJ Commit: ${formatCliError(e)}`);
      } finally {
        release?.();
        m.working = false;
        void refresh();
      }
    }),
    vscode.commands.registerCommand('jjGraphStudio.scm.describe', async (arg) => {
      const m = await chooseModel(arg, 'Edit Full Description');
      if (!m || !openDescribe) return;
      try {
        const current = await readComposer(m.root);
        if (current.id !== m.id) throw Error('Working copy changed. Refresh and retry.');
        if (!current.description.trim() && m.scm.inputBox.value) {
          vscode.window.showInformationMessage('Opening the saved description. Your title draft is kept separately.');
        }
        await openDescribe(
          (args) => jj(m.root, args),
          current.id,
          m.root,
          async (write) => {
            if (m.working) throw Error('Another JJ operation is running. Save again when it finishes.');
            m.working = true;
            try {
              await repository.withWrite(m.root, write);
              onChanged(m.root);
            } finally {
              m.working = false;
              void refresh();
            }
          },
        );
      } catch (e) {
        vscode.window.showErrorMessage(`JJ Description: ${formatCliError(e)}`);
      }
    }),
    vscode.commands.registerCommand('jjGraphStudio.scm.discardAll', async (group) => {
      let m = [...models.values()].find((item) => item.group === group);
      if (!m && group == null) m = (await chooseModel(undefined, 'Discard All JJ Changes')) ?? undefined;
      if (!m || !m.id || m.working || !vscode.workspace.isTrusted) return;
      const id = m.id;
      m.working = true;
      let release: (() => void) | undefined;
      try {
        release = await repository.acquire(m.root);
        const plan = discardAllFiles(m.root, [...m.entries.values()]);
        if (!plan.count || !plan.args.length) return;
        const verify = async () => {
          if ((await jj(m.root, ['log', '--no-graph', '-r', '@', '-T', 'commit_id'])).trim() !== id) {
            throw Error('Working copy changed. Refresh and try again.');
          }
          if (hasDirtyRepoFiles(vscode, m.root)) {
            throw Error('Save or close unsaved files in this repository first.');
          }
          const fresh = discardAllFiles(m.root, await readWorkingEntries(m.root, id));
          if (
            fresh.count !== plan.count ||
            JSON.stringify([...fresh.args].sort()) !== JSON.stringify([...plan.args].sort())
          ) {
            throw Error('Changes changed. Refresh and confirm again.');
          }
        };
        await verify();
        const confirm = await vscode.window.showWarningMessage(
          `Discard all ${plan.count} changed file(s)?`,
          {
            modal: true,
            detail:
              'Restore all files listed in Changes to their merged-parent state. Newly added files will be removed. Files in Conflicts are excluded. The current change and description are retained.',
          },
          'Discard All Changes',
        );
        if (confirm !== 'Discard All Changes') return;
        await verify();
        if ((await writeWithImmutable((a) => jj(m.root, a), ['restore', '--changes-in', id, '--', ...plan.args], verify)) !== null) {
          onChanged(m.root);
        }
      } catch (e) {
        vscode.window.showErrorMessage(`JJ Changes: ${formatCliError(e)}`);
      } finally {
        release?.();
        m.working = false;
        void refresh();
      }
    }),
    vscode.commands.registerCommand('jjGraphStudio.scm.openAll', async (group) => {
      let m = [...models.values()].find((item) => item.group === group);
      if (!m) {
        const available = [...models.values()].filter((item) => item.id && !item.working);
        if (available.length === 1) m = available[0];
        else if (available.length > 1) {
          m = (
            await vscode.window.showQuickPick(
              available.map((item) => ({ label: path.basename(item.root), description: item.root, m: item })),
              { title: 'Open JJ Working Copy Changes' },
            )
          )?.m;
        }
      }
      if (!m || m.working || !vscode.workspace.isTrusted) return;
      m.working = true;
      try {
        const id = (await jj(m.root, ['log', '--no-graph', '-r', '@', '-T', 'commit_id'])).trim();
        await openCommitDiff(m.root, id);
      } catch (e) {
        vscode.window.showErrorMessage(`JJ Changes: ${formatCliError(e)}`);
      } finally {
        m.working = false;
        void refresh();
      }
    }),
  );

  for (const kind of ['track', 'untrack'] as const) {
    context.subscriptions.push(vscode.commands.registerCommand(`jjGraphStudio.scm.${kind}`, (arg) => tracking(kind, arg)));
  }
  for (const kind of ['open', 'diff', 'discard', 'before', 'after', 'resolve'] as const) {
    context.subscriptions.push(vscode.commands.registerCommand(`jjGraphStudio.scm.${kind}`, (arg) => command(kind, arg)));
  }

  // Fallback polling runs only while window is focused and at least one JJ repo
  // exists; real-time updates come from `.jj` watchers and document saves.
  const timer = setInterval(() => {
    if (!busy && vscode.window.state.focused && models.size > 0) void refresh();
  }, 10_000);

  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => void refresh()),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (!isWorkspaceFileUri(doc.uri)) return;
      if (
        models.size === 0 ||
        [...models.keys()].some((root) => {
          const rel = path.relative(root, doc.uri.fsPath);
          return !!rel && !path.isAbsolute(rel) && !rel.startsWith('..' + path.sep) && rel !== '..';
        })
      ) {
        void refresh();
      }
    }),
    vscode.window.onDidChangeWindowState((state) => {
      if (state.focused) void refresh();
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => void refresh()),
    {
      dispose() {
        disposed = true;
        clearInterval(timer);
        for (const m of models.values()) disposeModel(m);
        models.clear();
      },
    },
  );

  void refresh();
  return () => {
    generation++;
    for (const m of models.values()) m.displayCache = null;
    void refresh();
  };
}
