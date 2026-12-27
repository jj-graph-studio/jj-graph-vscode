// Discover live refs with Git; perform only explicit, selected fetches with JJ.
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import type * as vscodeType from 'vscode';
import { getGitExecutable, getJjExecutable, LONG_TIMEOUT, NETWORK_TIMEOUT } from './jjClient';
import { repository } from './repository';

const run = promisify(execFile);

export interface RemoteHead {
  name: string;
  id: string;
}

export function parseRemoteHeads(raw: string): RemoteHead[] {
  const refs = new Map<string, string>();
  for (const line of raw.split(/\r?\n/)) {
    if (!line) continue;
    const match = /^([0-9a-f]{40}|[0-9a-f]{64})\trefs\/heads\/([^\x00-\x20\x7f]+)$/.exec(line);
    if (!match) throw Error('Unexpected Git remote branch listing.');
    const [, id, name] = match;
    if (refs.has(name) && refs.get(name) !== id) throw Error('Inconsistent remote branch listing.');
    refs.set(name, id);
  }
  return [...refs]
    .map(([name, id]) => ({ name, id }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function fetchArgs(remote: string, names: readonly string[]): string[] {
  if (typeof remote !== 'string' || !remote || remote === 'git' || /[\x00-\x20\x7f]/.test(remote)) {
    throw Error('Invalid Git remote.');
  }
  if (
    !Array.isArray(names) ||
    !names.length ||
    new Set(names).size !== names.length ||
    names.some((n) => typeof n !== 'string' || !n || /[\x00-\x20\x7f]/.test(n))
  ) {
    throw Error('Select valid remote branches.');
  }
  return ['git', 'fetch', '--remote', `exact:${remote}`, ...names.flatMap((n) => ['--branch', `exact:${n}`])];
}

export type ExecuteFn = (
  program: string,
  args: readonly string[],
  options: Record<string, unknown>,
) => Promise<{ stdout: string }>;

export interface FetchOptions {
  alive?: () => boolean;
  ui?: typeof vscodeType;
  execute?: ExecuteFn;
  withWrite?: <T>(cwd: string, fn: () => Promise<T>) => Promise<T>;
}

export async function fetchBranches(
  cwd: string,
  { alive = () => true, ui, execute, withWrite }: FetchOptions = {},
): Promise<boolean> {
  const vscode = ui ?? (require('vscode') as typeof vscodeType);
  const lock = withWrite ?? repository.withWrite;
  const exec: ExecuteFn = execute ?? ((program, args, options) => run(program, [...args], options));

  if (!vscode.workspace.isTrusted) throw Error('Trust this workspace before fetching.');

  const jjBin = execute ? 'jj' : getJjExecutable();
  const gitBin = execute ? 'git' : getGitExecutable();

  const jj = async (args: readonly string[], timeout = 15_000): Promise<string> =>
    (
      await exec(jjBin, ['--no-pager', '--color=never', ...args], {
        cwd,
        timeout,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
      })
    ).stdout;

  const root = (await jj(['--ignore-working-copy', 'git', 'root'])).trim();
  if (!root || /[\r\n]/.test(root)) throw Error('JJ did not return a valid Git backend directory.');
  const gitDir = path.resolve(cwd, root);

  const git = async (args: readonly string[], timeout = 15_000): Promise<string> =>
    (
      await exec(gitBin, [`--git-dir=${gitDir}`, ...args], {
        cwd,
        timeout,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
      })
    ).stdout;

  const remotes = [
    ...new Set((await git(['remote'])).split(/\r?\n/).filter((n) => n && n !== 'git')),
  ].sort((a, b) => (a === b ? 0 : a === 'origin' ? -1 : b === 'origin' ? 1 : a.localeCompare(b)));

  if (!alive()) return false;
  if (!remotes.length) {
    vscode.window.showInformationMessage('No Git remotes configured.');
    return false;
  }

  const remote =
    remotes.length === 1
      ? remotes[0]
      : await vscode.window.showQuickPick(remotes, {
          title: 'Fetch: Select remote',
          placeHolder: 'Select a Git remote',
        });
  if (!remote || !alive()) return false;

  let branches: RemoteHead[];
  try {
    branches = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `JJ: Listing branches on ${remote}` },
      async () => parseRemoteHeads(await git(['ls-remote', '--heads', '--', remote], LONG_TIMEOUT)),
    );
  } catch {
    throw Error(
      `Unable to list branches on ${remote}. Check network access and Git remote authentication.`,
    );
  }
  if (!alive()) return false;
  if (!branches.length) {
    vscode.window.showInformationMessage(`No branches found on ${remote}.`);
    return false;
  }

  let known: Set<string> | null = null;
  try {
    known = new Set(
      (
        await jj([
          '--ignore-working-copy',
          'bookmark',
          'list',
          '--remote',
          `exact:${remote}`,
          '-T',
          'if(remote, name ++ "\\n", "")',
        ])
      )
        .split(/\r?\n/)
        .filter(Boolean),
    );
  } catch {
    // Proceed without known-bookmark hints.
  }
  if (!alive()) return false;

  const items = branches.map((b) => ({
    label: b.name,
    description: known ? (known.has(b.name) ? 'Known to JJ' : 'New remote bookmark') : '',
    detail: b.id.slice(0, 12),
    name: b.name,
  }));

  const chosen = await vscode.window.showQuickPick(items, {
    title: `Fetch from ${remote}`,
    placeHolder: 'Select branches to fetch (one or more)',
    canPickMany: true,
    matchOnDescription: true,
    matchOnDetail: true,
    ignoreFocusOut: true,
  });
  if (!chosen?.length || !alive()) return false;

  const names = chosen.map((b) => b.name);
  if (names.some((n) => !branches.some((b) => b.name === n))) {
    throw Error('Invalid branch selection.');
  }
  const args = fetchArgs(remote, names);

  return lock(cwd, async () => {
    if (!alive() || !vscode.workspace.isTrusted) return false;
    if (!(await git(['remote'])).split(/\r?\n/).includes(remote)) {
      throw Error('Remote no longer exists. Open Fetch again.');
    }
    const label = `${names.length} ${names.length === 1 ? 'branch' : 'branches'}`;
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `JJ: Fetching ${label} from ${remote}` },
      () => jj(args, NETWORK_TIMEOUT),
    );
    vscode.window.showInformationMessage(`Fetched ${label} from ${remote}.`);
    return true;
  });
}
