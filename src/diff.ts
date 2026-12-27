import fs from 'node:fs/promises';
import path from 'node:path';
import * as vscode from 'vscode';
import {
  createRevisionContentCache,
  createSemaphore,
  formatDiffBuffer,
  preloadGitBlobs,
  type PreloadRequest,
} from './diffContent';
import { isCommitId, LARGE_MAX_BUFFER, runJj, runJjBuffer } from './jjClient';
import type { FileEntry, FileStatus } from './shared/messages';

const scheme = 'jj-graph-revision';
export const workingBaseScheme = 'jj-graph-working-base';

export function isRevisionScheme(value: string | undefined): boolean {
  return value === scheme || value === workingBaseScheme;
}

export interface DiffPair {
  original: vscode.Uri;
  modified: vscode.Uri;
}

interface PendingWorkingTab {
  title: string;
  previous: Set<vscode.Tab>;
  pairs: DiffPair[];
}

// Only tabs opened by our own working-copy Multi Diff may use this fallback.
// Weak keys let closed tabs be garbage-collected.
const workingTabs = new WeakMap<vscode.Tab, DiffPair[]>();
const pendingWorkingTabs = new Map<unknown, PendingWorkingTab>();
const contentCache = createRevisionContentCache();
const showLimit = createSemaphore(6);

function cacheKey(root: string, rev: string, p: string): string {
  return `${root}\0${rev}\0${p}`;
}

export function matchesWorkingTitle(label: unknown, title: string): boolean {
  // The label is ours; the surrounding file-count decoration belongs to
  // VS Code and can vary with locale and version.
  return (
    typeof label === 'string' &&
    (label === title ||
      label.startsWith(`${title} `) ||
      label.startsWith(`${title}(`) ||
      label.startsWith(`${title}（`))
  );
}

function groupKey(group: vscode.TabGroup | undefined): unknown {
  return group?.viewColumn ?? group;
}

function samePair(a: Partial<DiffPair>, b: Partial<DiffPair>): boolean {
  return (
    a.original?.toString() === b.original?.toString() &&
    a.modified?.toString() === b.modified?.toString()
  );
}

export function workingDiffPairs(tab: vscode.Tab | undefined): DiffPair[] {
  if (!tab) return [];
  const input = tab.input as { textDiffs?: DiffPair[] } | undefined;
  const native = Array.isArray(input?.textDiffs) ? input.textDiffs : [];
  const registered = workingTabs.get(tab);
  if (registered) {
    // Prefer authoritative native data if the host supplies it.
    return native.length
      ? registered.filter((p) => native.some((n) => samePair(p, n)))
      : registered;
  }
  const key = groupKey(tab.group);
  const pending = pendingWorkingTabs.get(key);
  if (!pending || tab.input instanceof vscode.TabInputTextDiff) return [];
  const matches = native.length
    ? native.some((n) => pending.pairs.some((p) => samePair(p, n)))
    : matchesWorkingTitle(tab.label, pending.title) && tab.isActive;
  if (matches && (!pending.previous.has(tab) || tab.isActive)) {
    const pairs = native.length
      ? pending.pairs.filter((p) => native.some((n) => samePair(p, n)))
      : pending.pairs;
    workingTabs.set(tab, pairs);
    pendingWorkingTabs.delete(key);
    return pairs;
  }
  return [];
}

const jj = (root: string, args: readonly string[]) =>
  runJj(root, args, { maxBuffer: LARGE_MAX_BUFFER, timeout: 15_000 });

export function safePath(root: string, p: string): string {
  if (
    typeof p !== 'string' ||
    !p ||
    p.includes('\0') ||
    p.includes('\\') ||
    p.split('/').some((x) => !x || x === '.' || x === '..') ||
    path.isAbsolute(p) ||
    /^[a-z]:/i.test(p)
  ) {
    throw Error('Invalid repository path');
  }
  const full = path.resolve(root, p);
  const rel = path.relative(root, full);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    throw Error('Path outside repository');
  }
  return full;
}

export function revisionUri(
  root: string,
  rev: string,
  p: string,
  uriScheme: string = scheme,
): vscode.Uri {
  return vscode.Uri.file(safePath(root, p)).with({
    scheme: uriScheme,
    query: JSON.stringify({ root, rev, p }),
  });
}

export function emptyRevisionUri(
  root: string,
  rev: string,
  p: string,
  uriScheme: string = scheme,
): vscode.Uri {
  return revisionUri(root, rev, p, uriScheme).with({
    query: JSON.stringify({ root, rev, p, empty: true }),
  });
}

export function registerDiff(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.window.tabGroups.onDidChangeTabs((e) => {
      for (const tab of [...e.opened, ...e.changed]) workingDiffPairs(tab);
      void vscode.commands.executeCommand('jjGraphStudio.selection.refreshContext');
    }),
    {
      dispose() {
        pendingWorkingTabs.clear();
        contentCache.clear();
      },
    },
  );

  const provider: vscode.TextDocumentContentProvider = {
    async provideTextDocumentContent(uri) {
      const { root, rev, p, empty } = JSON.parse(uri.query) as {
        root: string;
        rev: string;
        p: string;
        empty?: boolean;
      };
      if (!isCommitId(rev)) throw Error('Invalid revision');
      safePath(root, p);
      if (empty === true) return '';
      const key = cacheKey(root, rev, p);
      const cached = contentCache.get(key);
      if (cached !== undefined) return cached;

      const text = await showLimit(async () => {
        const again = contentCache.get(key);
        if (again !== undefined) return again;
        const buf = await runJjBuffer(
          root,
          ['--ignore-working-copy', 'file', 'show', '-r', rev, '--', `file:${JSON.stringify(p)}`],
          { maxBuffer: LARGE_MAX_BUFFER, timeout: 15_000 },
        );
        const formatted = formatDiffBuffer(buf);
        contentCache.set(key, formatted);
        return formatted;
      });
      return text;
    },
  };

  for (const uriScheme of [scheme, workingBaseScheme]) {
    context.subscriptions.push(
      vscode.workspace.registerTextDocumentContentProvider(uriScheme, provider),
    );
  }
}

export function revisionTitle(id: string, description: unknown): string {
  const first = typeof description === 'string' ? description.split(/\r?\n/, 1)[0].trim() : '';
  return first || id.slice(0, 12);
}

interface CommitMeta {
  parents: string[];
  conflict: boolean;
  description: string;
}

async function readCommitMeta(root: string, id: string): Promise<CommitMeta> {
  const raw = await jj(root, [
    '--ignore-working-copy',
    'log',
    '--no-graph',
    '-r',
    id,
    '-T',
    'parents.map(|p| p.commit_id()).join(" ") ++ "\\x1f" ++ if(conflict, "1", "0") ++ "\\x1f" ++ description',
  ]);
  const [parentList, conflict, ...desc] = raw.split('\x1f');
  return {
    parents: (parentList || '').trim().split(/\s+/).filter(Boolean),
    conflict: conflict === '1',
    description: desc.join('\x1f'),
  };
}

export async function openCommitDiff(
  cwd: string,
  id: string,
  compareFrom?: string,
): Promise<void> {
  if (!isCommitId(id) || (compareFrom !== undefined && !isCommitId(compareFrom))) {
    throw Error('Invalid commit ID');
  }
  const root = (await jj(cwd, ['root'])).trim();
  const [meta, current] = await Promise.all([
    readCommitMeta(root, id),
    jj(root, ['log', '--no-graph', '-r', '@', '-T', 'commit_id']).then((s) => s.trim()),
  ]);
  const parents = meta.parents;
  if (!parents.length && !compareFrom) {
    vscode.window.showInformationMessage('Root revision has no parent changes.');
    return;
  }
  if (!parents.every(isCommitId)) throw Error('Could not determine parent revision');
  const parent = compareFrom || parents[0];

  const template =
    'status_char ++ "\\x1f" ++ if(status_char == "A", "", source.path()) ++ "\\x1f" ++ if(status_char == "D", "", target.path()) ++ "\\x1e"';
  const [raw, parentMeta] = await Promise.all([
    jj(root, ['--ignore-working-copy', 'diff', '--from', parent, '--to', id, '-T', template]),
    readCommitMeta(root, parent).catch(() => ({ parents: [], conflict: true, description: '' })),
  ]);

  let entries: FileEntry[] = raw
    .split('\x1e')
    .filter(Boolean)
    .map((line) => {
      const fields = line.split('\x1f');
      if (fields.length !== 3 || !/^[MADRC]$/.test(fields[0])) {
        throw Error(`Unexpected JJ diff entry: ${line}`);
      }
      const [status, before, after] = fields;
      return { status: status as FileStatus, before, after };
    });
  if (!entries.length) {
    vscode.window.showInformationMessage('This change has no modified files.');
    return;
  }

  const working = !compareFrom && current === id && parents.length === 1;

  // Fast batch preload via Git object store for non-conflicted commits so large
  // diffs (including binary meshes/data files) open in milliseconds instead of
  // spawning 100+ concurrent `jj file show` processes.
  let binaryPaths = new Set<string>();
  try {
    const requests: PreloadRequest[] = [];
    for (const { before, after } of entries) {
      if (before && !parentMeta.conflict) {
        requests.push({ key: cacheKey(root, parent, before), rev: parent, path: before });
      }
      if (after && !meta.conflict && (!working || compareFrom !== undefined)) {
        requests.push({ key: cacheKey(root, id, after), rev: id, path: after });
      }
    }
    if (requests.length) {
      const gitRootRaw = (await jj(root, ['--ignore-working-copy', 'git', 'root'])).trim();
      if (gitRootRaw && !/[\r\n]/.test(gitRootRaw)) {
        const gitDir = path.resolve(root, gitRootRaw);
        const { binaryKeys, largeKeys } = await preloadGitBlobs(gitDir, requests, contentCache);
        for (const entry of entries) {
          const leftKey = entry.before ? cacheKey(root, parent, entry.before) : '';
          const rightKey = entry.after ? cacheKey(root, id, entry.after) : '';
          if (
            (leftKey && (binaryKeys.has(leftKey) || largeKeys.has(leftKey))) ||
            (rightKey && (binaryKeys.has(rightKey) || largeKeys.has(rightKey)))
          ) {
            binaryPaths.add(entry.after || entry.before);
          }
        }
      }
    }
  } catch {
    // Non-Git backend or unexpected error: fall back cleanly to `jj file show`.
  }

  // If a commit touches many files (especially when mostly binary/large files),
  // let the user open only text files to avoid creating dozens of empty binary
  // Monaco diff editors in VS Code's Multi Diff view.
  if (entries.length > 40 && binaryPaths.size > 0 && binaryPaths.size < entries.length) {
    const textEntries = entries.filter((e) => !binaryPaths.has(e.after || e.before));
    const choice = await vscode.window.showQuickPick(
      [
        {
          label: `Open Text Files Only (${textEntries.length})`,
          description: `Skip ${binaryPaths.size} binary/large files`,
          mode: 'text' as const,
        },
        {
          label: `Open All Changed Files (${entries.length})`,
          description: 'Binary/large files shown as lightweight placeholders',
          mode: 'all' as const,
        },
      ],
      { title: `${entries.length} Changed Files`, placeHolder: 'Choose which files to open in Multi Diff' },
    );
    if (!choice) return;
    if (choice.mode === 'text') entries = textEntries;
  } else if (entries.length > 150) {
    const choice = await vscode.window.showWarningMessage(
      `This change modifies ${entries.length} files. Opening all of them in Multi Diff may be slow.`,
      { modal: true },
      'Open All',
    );
    if (choice !== 'Open All') return;
  }

  const rootReal = await fs.realpath(root);
  const resources: Array<[vscode.Uri, vscode.Uri | undefined, vscode.Uri | undefined]> = [];

  for (const { before, after } of entries) {
    const label = vscode.Uri.file(safePath(root, after || before));
    // An added file has no original URI in the native tab API unless we
    // supply a real, empty virtual document. Keep the actual parent identity.
    const left = before
      ? revisionUri(root, parent, before, working ? workingBaseScheme : scheme)
      : working && after
        ? emptyRevisionUri(root, parent, after, workingBaseScheme)
        : undefined;
    let right: vscode.Uri | undefined = after ? revisionUri(root, id, after) : undefined;
    if (!compareFrom && after && current === id) {
      const full = safePath(root, after);
      try {
        const stat = await fs.lstat(full);
        const real = await fs.realpath(full);
        const relative = path.relative(rootReal, real);
        if (
          stat.isFile() &&
          !path.isAbsolute(relative) &&
          relative !== '..' &&
          !relative.startsWith('..' + path.sep)
        ) {
          right = vscode.Uri.file(full);
        }
      } catch {
        // Missing or special file: preserve the read-only revision.
      }
    }
    resources.push([label, left, right]);
  }

  const title = compareFrom
    ? `${revisionTitle(compareFrom, parentMeta.description)} → ${revisionTitle(id, meta.description)} — Compare`
    : `${current === id ? 'Working Copy (@)' : revisionTitle(id, meta.description)}${parents.length > 1 ? ' · first parent' : ''} — Changes`;

  const group = vscode.window.tabGroups.activeTabGroup;
  const previous = new Set(group.tabs);
  // Register expected pairs before opening, because the tab model may update
  // after the command returns. VS Code localizes and appends a file count.
  const pairs: DiffPair[] = resources
    .filter((r): r is [vscode.Uri, vscode.Uri, vscode.Uri] => !!r[1] && r[2]?.scheme === 'file')
    .map((r) => ({ original: r[1], modified: r[2] }));
  const pending: PendingWorkingTab = { title, previous, pairs };
  const key = groupKey(group);
  if (working) pendingWorkingTabs.set(key, pending);
  try {
    await vscode.commands.executeCommand('vscode.changes', title, resources);
    if (working) {
      const g = vscode.window.tabGroups.activeTabGroup;
      const tab = g.activeTab;
      if (tab && groupKey(g) === key) workingDiffPairs(tab);
      void vscode.commands.executeCommand('jjGraphStudio.selection.refreshContext');
    }
  } finally {
    if (working) {
      setTimeout(() => {
        if (pendingWorkingTabs.get(key) === pending) pendingWorkingTabs.delete(key);
      }, 15_000);
    }
  }
}

export async function openFileDiff(
  cwd: string,
  id: string,
  entry: Pick<FileEntry, 'before' | 'after'>,
): Promise<void> {
  if (!isCommitId(id)) throw Error('Invalid commit ID');
  const root = (await jj(cwd, ['root'])).trim();
  const [parentsRaw, current] = await Promise.all([
    jj(root, ['--ignore-working-copy', 'log', '--no-graph', '-r', id, '-T', 'parents.map(|p| p.commit_id()).join(" ")']),
    entry.after ? jj(root, ['log', '--no-graph', '-r', '@', '-T', 'commit_id']).then((s) => s.trim()) : Promise.resolve(''),
  ]);
  const parents = parentsRaw.trim().split(/\s+/).filter(Boolean);
  if (!parents.length || !parents.every(isCommitId)) {
    throw Error('No parent available for diff.');
  }
  const parent = parents[0];
  const { before, after } = entry;
  const empty = emptyRevisionUri(root, id, after || before);
  const left = before ? revisionUri(root, parent, before) : emptyRevisionUri(root, parent, after);
  let right = after ? revisionUri(root, id, after) : empty;
  if (after && current === id) {
    const full = safePath(root, after);
    try {
      const stat = await fs.lstat(full);
      const real = await fs.realpath(full);
      const rel = path.relative(await fs.realpath(root), real);
      if (stat.isFile() && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)) {
        right = vscode.Uri.file(full);
      }
    } catch {
      // Fall back to read-only revision.
    }
  }
  await vscode.commands.executeCommand(
    'vscode.diff',
    left,
    right,
    `${path.basename(after || before)}${parents.length > 1 ? ' · first parent' : ''} — JJ Changes`,
  );
}
