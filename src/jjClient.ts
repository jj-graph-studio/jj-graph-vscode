import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import type * as vscodeType from 'vscode';

const execFileAsync = promisify(execFile);

export const DEFAULT_TIMEOUT = 20_000;
export const LONG_TIMEOUT = 60_000;
export const NETWORK_TIMEOUT = 180_000;
export const DEFAULT_MAX_BUFFER = 16 * 1024 * 1024;
export const LARGE_MAX_BUFFER = 32 * 1024 * 1024;

export interface RunOptions {
  timeout?: number;
  maxBuffer?: number;
  interactive?: boolean;
  env?: NodeJS.ProcessEnv;
}

export type JjRunner = (args: readonly string[], options?: RunOptions) => Promise<string>;
export type GitRunner = (args: readonly string[], options?: RunOptions) => Promise<string>;

export function isCommitId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-f0-9]{40,64}$/.test(id);
}

export function isRootCommitId(id: string): boolean {
  return /^0+$/.test(id);
}

export function isNonRootCommitId(id: unknown): id is string {
  return isCommitId(id) && !isRootCommitId(id);
}

export function formatCliError(err: unknown): string {
  if (err && typeof err === 'object') {
    const e = err as { stderr?: unknown; message?: unknown };
    if (e.stderr) return String(e.stderr);
    if (e.message) return String(e.message);
  }
  return String(err);
}

function tryVscode(): typeof vscodeType | null {
  try {
    return require('vscode') as typeof vscodeType;
  } catch {
    return null;
  }
}

export function getJjExecutable(): string {
  const configured = tryVscode()?.workspace
    ?.getConfiguration?.('jjGraphStudio')
    ?.get<string>('executablePath', 'jj')
    ?.trim();
  return configured || 'jj';
}

export function getGitExecutable(): string {
  const configured = tryVscode()?.workspace
    ?.getConfiguration?.('jjGraphStudio')
    ?.get<string>('gitPath', 'git')
    ?.trim();
  return configured || 'git';
}

function nonInteractiveEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    ...extra,
  };
}

export async function runJj(
  cwd: string,
  args: readonly string[],
  options: RunOptions = {},
): Promise<string> {
  const { interactive = false, timeout = DEFAULT_TIMEOUT, maxBuffer = DEFAULT_MAX_BUFFER, env } = options;
  const { stdout } = await execFileAsync(getJjExecutable(), ['--no-pager', '--color=never', ...args], {
    cwd,
    maxBuffer,
    ...(interactive ? { env: env ? { ...process.env, ...env } : process.env } : { timeout, env: nonInteractiveEnv(env) }),
  });
  return stdout;
}

export async function runJjBuffer(
  cwd: string,
  args: readonly string[],
  options: RunOptions = {},
): Promise<Buffer> {
  const { timeout = DEFAULT_TIMEOUT, maxBuffer = DEFAULT_MAX_BUFFER, env } = options;
  const { stdout } = await execFileAsync(getJjExecutable(), ['--no-pager', '--color=never', ...args], {
    cwd,
    encoding: 'buffer',
    maxBuffer,
    timeout,
    env: nonInteractiveEnv(env),
  });
  return stdout;
}

export async function runGit(
  cwd: string,
  args: readonly string[],
  options: RunOptions = {},
): Promise<string> {
  const { timeout = DEFAULT_TIMEOUT, maxBuffer = DEFAULT_MAX_BUFFER, env } = options;
  const { stdout } = await execFileAsync(getGitExecutable(), [...args], {
    cwd,
    maxBuffer,
    timeout,
    env: nonInteractiveEnv(env),
  });
  return stdout;
}

export function createJjRunner(cwd: string, defaults?: RunOptions): JjRunner {
  return (args, options) => runJj(cwd, args, { ...defaults, ...options });
}

export function createGitRunner(cwd: string, defaults?: RunOptions): GitRunner {
  return (args, options) => runGit(cwd, args, { ...defaults, ...options });
}

export function isWorkspaceFileUri(uri: { scheme: string } | undefined | null): boolean {
  return !!uri && (uri.scheme === 'file' || uri.scheme === 'vscode-remote');
}

export function hasDirtyRepoFiles(
  vscode: typeof vscodeType,
  root: string,
  authority?: string,
): boolean {
  return vscode.workspace.textDocuments.some((doc) => {
    if (!doc.isDirty || !isWorkspaceFileUri(doc.uri)) return false;
    if (authority !== undefined && doc.uri.scheme === 'vscode-remote' && doc.uri.authority !== authority) {
      return false;
    }
    const rel = path.relative(root, doc.uri.fsPath);
    return !!rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
  });
}

// Fetch change_ids or descriptions for many commits in a single JJ invocation,
// preserving the caller's order.
export async function readCommitFieldMap(
  jj: JjRunner,
  ids: readonly string[],
  fieldTemplate: string,
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (!ids.length) return map;
  const raw = await jj([
    '--ignore-working-copy',
    'log',
    '--no-graph',
    '-r',
    ids.join('|'),
    '-T',
    `commit_id ++ "\\x1f" ++ ${fieldTemplate} ++ "\\x1e"`,
  ]);
  for (const row of raw.split('\x1e')) {
    if (!row) continue;
    const sep = row.indexOf('\x1f');
    if (sep <= 0) continue;
    map.set(row.slice(0, sep), row.slice(sep + 1));
  }
  return map;
}
