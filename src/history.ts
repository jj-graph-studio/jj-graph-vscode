// File history and evolution are separate graph modes. No mutation is needed
// to browse either mode. Exact path matching does not imply rename ancestry.
import path from 'node:path';
import * as vscode from 'vscode';
import { emptyRevisionUri, openCommitDiff, revisionUri, safePath } from './diff';
import {
  createJjRunner,
  formatCliError,
  hasDirtyRepoFiles,
  isCommitId,
  type JjRunner,
  LARGE_MAX_BUFFER,
  LONG_TIMEOUT,
} from './jjClient';
import { repository } from './repository';
import type { MiniGraphRowData } from './shared/messages';

export const revset = 'all() | ::remote_bookmarks()';

export const jjAt = (root: string): JjRunner =>
  createJjRunner(root, { maxBuffer: LARGE_MAX_BUFFER, timeout: LONG_TIMEOUT });

function selector(p: string): string {
  return `file:${JSON.stringify(p)}`;
}

function parseIds(raw: string): string[] {
  return raw
    .split(/\s+/)
    .filter(Boolean)
    .map((id) => {
      if (!isCommitId(id)) throw Error('Invalid revision in history');
      return id;
    });
}

export async function fileHistoryIds(jj: JjRunner, p: string): Promise<string[]> {
  return parseIds(
    await jj([
      '--ignore-working-copy',
      'log',
      '--no-graph',
      '-r',
      revset,
      '-n',
      '10001',
      '-T',
      'commit_id ++ "\\n"',
      '--',
      selector(p),
    ]),
  );
}

const evolutionTemplate =
  'commit.commit_id() ++ "\\x1f" ++ predecessors.map(|p| p.commit_id()).join(" ") ++ "\\x1f" ++ commit.committer().timestamp().format("%Y-%m-%d %H:%M:%S") ++ "\\x1f" ++ commit.change_id() ++ "\\x1f" ++ operation.description().first_line() ++ "\\x1e"';

export interface EvolutionRow extends MiniGraphRowData {
  date: string;
  change: string;
}

export function parseEvolution(raw: string): EvolutionRow[] {
  return raw
    .split('\x1e')
    .filter(Boolean)
    .map((line) => {
      const [id, parents, date, change, ...op] = line.split('\x1f');
      if (!isCommitId(id) || !change) throw Error('Unexpected evolution entry');
      return {
        id,
        parents: parseIds(parents || ''),
        date,
        change,
        current: false,
        conflict: false,
        resolvedConflict: false,
        description: `${date} · ${op.join('\x1f') || id.slice(0, 12)}`,
        bookmarks: [],
        remotes: [],
      };
    });
}

export async function evolutionRows(jj: JjRunner, id: string): Promise<EvolutionRow[]> {
  if (!isCommitId(id)) throw Error('Invalid revision');
  return parseEvolution(
    await jj(['--ignore-working-copy', 'evolog', '--no-graph', '-r', id, '-n', '500', '-T', evolutionTemplate]),
  );
}

export interface RevisionInfo {
  id: string;
  change: string;
  parents: string[];
  conflict: boolean;
}

export async function revisionInfo(jj: JjRunner, id: string): Promise<RevisionInfo> {
  if (!isCommitId(id)) throw Error('Invalid revision');
  const raw = await jj([
    '--ignore-working-copy',
    'log',
    '--no-graph',
    '-r',
    id,
    '-T',
    'commit_id ++ "\\x1f" ++ change_id ++ "\\x1f" ++ parents.map(|p| p.commit_id()).join(" ") ++ "\\x1f" ++ if(conflict,"1","0")',
  ]);
  const [commit, change, parents, conflict] = raw.split('\x1f');
  if (commit !== id || !change || (conflict !== '0' && conflict !== '1')) {
    throw Error('Revision unavailable');
  }
  return { id, change, parents: parseIds(parents || ''), conflict: conflict === '1' };
}

export function sameParents(a: Pick<RevisionInfo, 'parents'>, b: Pick<RevisionInfo, 'parents'>): boolean {
  return JSON.stringify(a.parents) === JSON.stringify(b.parents);
}

async function pathExists(jj: JjRunner, id: string, p: string): Promise<boolean> {
  const raw = await jj([
    '--ignore-working-copy',
    'file',
    'list',
    '-r',
    id,
    '-T',
    'path ++ "\\x1e"',
    '--',
    selector(p),
  ]);
  return raw.split('\x1e').includes(p);
}

async function openSnapshotFile(
  root: string,
  jj: JjRunner,
  from: string,
  to: string,
  p: string,
  { label = 'File History', firstParent = false }: { label?: string; firstParent?: boolean } = {},
): Promise<void> {
  safePath(root, p);
  const [left, right] = await Promise.all([pathExists(jj, from, p), pathExists(jj, to, p)]);
  if (!left && !right) {
    vscode.window.showInformationMessage('File is absent in both snapshots.');
    return;
  }
  const a = left ? revisionUri(root, from, p) : emptyRevisionUri(root, from, p);
  const b = right ? revisionUri(root, to, p) : emptyRevisionUri(root, to, p);
  await vscode.commands.executeCommand(
    'vscode.diff',
    a,
    b,
    `${path.basename(p)} — ${label}${firstParent ? ' (first parent)' : ''}`,
    { preview: true, preserveFocus: true },
  );
}

export async function openHistoryFile(root: string, id: string, p: string): Promise<void> {
  const jj = jjAt(root);
  const info = await revisionInfo(jj, id);
  if (!info.parents.length) return;
  return openSnapshotFile(root, jj, info.parents[0], id, p, { firstParent: info.parents.length > 1 });
}

export async function openEvolutionDiff(
  root: string,
  from: string,
  to: string,
  p?: string,
): Promise<void> {
  const jj = jjAt(root);
  const a = await revisionInfo(jj, from);
  const b = await revisionInfo(jj, to);
  const same = sameParents(a, b);
  if (!same) {
    const answer = await vscode.window.showInformationMessage(
      'These versions have different parents. Native snapshot comparison may include unrelated changes from a rebase.',
      { modal: true },
      'Compare Snapshots',
    );
    if (answer !== 'Compare Snapshots') return;
  }
  if (p) {
    return openSnapshotFile(root, jj, from, to, p, {
      label: same ? 'Evolution' : 'Evolution (snapshot comparison)',
    });
  }
  return openCommitDiff(root, to, from);
}

export async function checkSplit(jj: JjRunner, current: string, old: string): Promise<RevisionInfo> {
  const [a, b] = await Promise.all([revisionInfo(jj, current), revisionInfo(jj, old)]);
  if (a.id === b.id || a.change !== b.change || a.conflict || b.conflict || a.parents.length !== 1 || !sameParents(a, b)) {
    throw Error('Split requires two conflict-free versions of the same change with identical single parents.');
  }
  if ((await jj(['--ignore-working-copy', 'log', '--no-graph', '-r', '@ & mutable()', '-T', 'commit_id'])).trim() !== current) {
    throw Error('Only the current mutable working-copy change can be split in this version.');
  }
  if ((await jj(['--ignore-working-copy', 'log', '--no-graph', '-r', `${current}+`, '-T', 'commit_id'])).trim()) {
    throw Error('Split currently requires a working-copy change with no descendants.');
  }
  const versions = await evolutionRows(jj, current);
  if (!versions.some((r) => r.id === old)) {
    throw Error('Selected snapshot is no longer in the evolution history.');
  }
  const delta = await jj(['--ignore-working-copy', 'diff', '--summary', '--from', old, '--to', current]);
  if (!delta.trim()) throw Error('These snapshots have identical content.');
  const first = await jj(['--ignore-working-copy', 'diff', '--summary', '-r', old]);
  if (!first.trim()) throw Error('The earlier snapshot contains no changes to split.');
  return a;
}

export async function splitSnapshot(
  root: string,
  current: string,
  old: string,
  onChanged: (root: string) => void,
): Promise<boolean> {
  return repository.withWrite(root, async () => {
    const jj = jjAt(root);
    const dirty = () => hasDirtyRepoFiles(vscode, root);
    if (dirty()) throw Error('Save all repository files before splitting.');
    // Take a normal snapshot first, then confirm the exact selected version.
    if ((await jj(['log', '--no-graph', '-r', '@', '-T', 'commit_id'])).trim() !== current) {
      throw Error('Working copy changed. Refresh Evolution.');
    }
    await checkSplit(jj, current, old);
    const description = await vscode.window.showInputBox({
      prompt: 'Description for the new change (after the selected snapshot)',
      placeHolder: 'Later changes',
    });
    if (description === undefined) return false;
    const choice = await vscode.window.showWarningMessage(
      `Split working copy at ${old.slice(0, 12)}?`,
      {
        modal: true,
        detail:
          'The original change retains its description and bookmarks. A new child receives the later changes. The final content must remain identical. This uses two JJ operations; if an operation fails, inspect the operation log before undoing.',
      },
      'Split Change',
    );
    if (choice !== 'Split Change') return false;
    if (dirty() || (await jj(['log', '--no-graph', '-r', '@', '-T', 'commit_id'])).trim() !== current) {
      throw Error('Working copy changed. Refresh Evolution.');
    }
    await checkSplit(jj, current, old);
    let started = false;
    try {
      await jj(['new', current, '-m', description]);
      started = true;
      const child = (await jj(['--ignore-working-copy', 'log', '--no-graph', '-r', '@', '-T', 'commit_id'])).trim();
      const childInfo = await revisionInfo(jj, child);
      if (childInfo.parents.length !== 1 || childInfo.parents[0] !== current || childInfo.conflict) {
        throw Error('New child could not be verified.');
      }
      if (dirty() || (await jj(['log', '--no-graph', '-r', '@', '-T', 'commit_id'])).trim() !== child) {
        throw Error('Working copy changed before restore.');
      }
      await jj(['restore', '--from', old, '--to', current, '--restore-descendants']);
      const final = (await jj(['--ignore-working-copy', 'log', '--no-graph', '-r', '@', '-T', 'commit_id'])).trim();
      const info = await revisionInfo(jj, final);
      if (info.conflict || info.change !== childInfo.change || info.parents.length !== 1) {
        throw Error('Could not verify final child.');
      }
      const parent = await revisionInfo(jj, info.parents[0]);
      const original = await revisionInfo(jj, current);
      if (parent.change !== original.change || !sameParents(parent, original) || parent.conflict) {
        throw Error('Could not verify preserved original change.');
      }
      if (
        (await jj(['--ignore-working-copy', 'diff', '--summary', '--from', current, '--to', final])).trim() ||
        (await jj(['--ignore-working-copy', 'diff', '--summary', '--from', old, '--to', parent.id])).trim()
      ) {
        throw Error('Snapshot verification failed.');
      }
      vscode.window.showInformationMessage('Split complete. Both snapshot contents verified.');
      return true;
    } catch (e) {
      if (started) {
        throw Error(`${formatCliError(e)} A split operation already ran; inspect jj op log before undoing.`);
      }
      throw e;
    } finally {
      onChanged(root);
    }
  });
}
