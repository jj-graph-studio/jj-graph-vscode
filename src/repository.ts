// Shared repository coordination. Cache discovery, not mutable working-copy state.
import fs from 'node:fs/promises';
import path from 'node:path';
import type * as vscodeType from 'vscode';
import { runJj } from './jjClient';

export interface RepositoryManagerOptions {
  discover?: (cwd: string) => Promise<string>;
  now?: () => number;
  ttl?: number;
  maxRoots?: number;
}

export interface RepositoryManager {
  root(cwd: string, fresh?: boolean): Promise<string>;
  invalidate(cwd: string): void;
  acquire(cwd: string): Promise<() => void>;
  withWrite<T>(cwd: string, fn: () => Promise<T>): Promise<T>;
  isWriting(root: string): boolean;
}

export function createRepositoryManager({
  discover = async (cwd: string) => {
    const stdout = await runJj(cwd, ['root'], { timeout: 15_000, maxBuffer: 1024 * 1024 });
    const root = stdout.trim();
    if (!path.isAbsolute(root)) throw Error('Invalid repository root.');
    return fs.realpath(root);
  },
  now = Date.now,
  ttl = 30_000,
  maxRoots = 64,
}: RepositoryManagerOptions = {}): RepositoryManager {
  const roots = new Map<string, { root: string; at: number }>();
  const pending = new Map<string, Promise<string>>();
  const writers = new Set<string>();

  async function root(cwd: string, fresh = false): Promise<string> {
    const key = path.resolve(cwd);
    const cached = roots.get(key);
    if (!fresh && cached && now() - cached.at < ttl) return cached.root;
    const inflight = pending.get(key);
    if (inflight) return inflight;

    const work = Promise.resolve()
      .then(() => discover(key))
      .then(
        (value) => {
          roots.delete(key);
          roots.set(key, { root: value, at: now() });
          while (roots.size > maxRoots) {
            const oldest = roots.keys().next().value;
            if (oldest !== undefined) roots.delete(oldest);
          }
          return value;
        },
        (err) => {
          roots.delete(key);
          throw err;
        },
      )
      .finally(() => {
        pending.delete(key);
      });

    pending.set(key, work);
    return work;
  }

  function invalidate(cwd: string): void {
    roots.delete(path.resolve(cwd));
  }

  async function acquire(cwd: string): Promise<() => void> {
    // Re-discover on writes so a replaced/nested repository cannot inherit a
    // stale lock identity. Canonical roots make different workspace paths agree.
    const key = await root(cwd, true);
    if (writers.has(key)) {
      throw Error('Another JJ operation is running in this repository. Try again when it finishes.');
    }
    writers.add(key);
    let released = false;
    return () => {
      if (!released) {
        released = true;
        writers.delete(key);
      }
    };
  }

  async function withWrite<T>(cwd: string, fn: () => Promise<T>): Promise<T> {
    const release = await acquire(cwd);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  function isWriting(canonicalRoot: string): boolean {
    return writers.has(canonicalRoot);
  }

  return { root, invalidate, acquire, withWrite, isWriting };
}

// Fast local filesystem pre-check so background polling never spawns `jj root`
// repeatedly in non-JJ workspaces.
export async function hasJjDirectory(cwd: string): Promise<boolean> {
  let dir = path.resolve(cwd);
  for (let depth = 0; depth < 64; depth++) {
    try {
      const stat = await fs.stat(path.join(dir, '.jj'));
      if (stat.isDirectory()) return true;
    } catch {
      // keep walking upward
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return false;
}

// At most one refresh query per consumer. A newer request invalidates an
// in-flight result and produces one trailing refresh, not an unbounded queue.
export function createRefreshQueue(task: (isCurrent: () => boolean) => Promise<void> | void): () => Promise<void> {
  let generation = 0;
  let pending = false;
  let running: Promise<void> | null = null;

  async function drain(): Promise<void> {
    try {
      while (pending) {
        pending = false;
        const revision = generation;
        await task(() => revision === generation);
      }
    } finally {
      running = null;
    }
  }

  return () => {
    generation++;
    pending = true;
    if (!running) running = Promise.resolve().then(drain);
    return running;
  };
}

// Watch `.jj/repo/op_heads/heads` and `.jj/working_copy` for external JJ CLI
// mutations without recursively watching every build artifact in the workspace.
export function createJjWatcher(
  vscode: typeof vscodeType,
  root: string,
  onChange: () => void,
  debounceMs = 250,
): vscodeType.Disposable {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const trigger = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(onChange, debounceMs);
  };
  const base = vscode.Uri.file(root);
  const opHeads = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(base, '.jj/repo/op_heads/**'));
  const workingCopy = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(base, '.jj/working_copy/**'));
  const subscriptions: vscodeType.Disposable[] = [
    opHeads,
    workingCopy,
    opHeads.onDidCreate(trigger),
    opHeads.onDidChange(trigger),
    opHeads.onDidDelete(trigger),
    workingCopy.onDidCreate(trigger),
    workingCopy.onDidChange(trigger),
    workingCopy.onDidDelete(trigger),
  ];
  return {
    dispose() {
      if (timer) clearTimeout(timer);
      for (const s of subscriptions) s.dispose();
    },
  };
}

export const repository = createRepositoryManager();
