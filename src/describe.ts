import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { writeWithImmutable } from './actions';
import { formatCliError, isNonRootCommitId, type JjRunner } from './jjClient';

const scheme = 'jj-graph-describe';

export type DescribeWriteLock = (write: () => Promise<void>) => Promise<void>;

export type OpenDescribeFn = (
  jj: JjRunner,
  id: string,
  workspaceKey: string,
  withWrite: DescribeWriteLock,
) => Promise<void>;

interface DescribeSession {
  id: string;
  change: string;
  workspaceKey: string;
  jj: JjRunner;
  withWrite: DescribeWriteLock;
  description: string;
  bytes: Buffer;
  ctime: number;
  mtime: number;
  saving: boolean;
  uncertain: boolean;
}

export function registerDescribe(context: vscode.ExtensionContext): OpenDescribeFn {
  const sessions = new Map<string, DescribeSession>();
  const events = new vscode.EventEmitter<vscode.FileChangeEvent[]>();

  const get = (uri: vscode.Uri): DescribeSession => {
    const entry = sessions.get(uri.path);
    if (!entry) throw vscode.FileSystemError.FileNotFound(uri);
    return entry;
  };

  const candidates = async (jj: JjRunner, change: string): Promise<string[]> =>
    (await jj(['--ignore-working-copy', 'log', '--no-graph', '-r', change, '-T', 'commit_id ++ "\\n"']))
      .split(/\s+/)
      .filter(Boolean);

  const provider: vscode.FileSystemProvider = {
    onDidChangeFile: events.event,
    watch() {
      return new vscode.Disposable(() => {});
    },
    stat(uri) {
      if (uri.path === '/') return { type: vscode.FileType.Directory, ctime: 0, mtime: 0, size: 0 };
      const e = get(uri);
      return { type: vscode.FileType.File, ctime: e.ctime, mtime: e.mtime, size: e.bytes.length };
    },
    readDirectory(uri) {
      if (uri.path !== '/') throw vscode.FileSystemError.FileNotADirectory(uri);
      return [...sessions.keys()].map((p) => [p.slice(1), vscode.FileType.File]);
    },
    readFile(uri) {
      return get(uri).bytes;
    },
    async writeFile(uri, content) {
      const e = get(uri);
      if (e.saving) throw vscode.FileSystemError.Unavailable('Description save already in progress.');
      e.saving = true;
      try {
        const next = Buffer.from(content);
        if (next.equals(e.bytes)) return;
        await e.withWrite(async () => {
          if (e.uncertain) throw Error('Revision identity changed. Reopen Describe from the graph.');
          const verify = async () => {
            const ids = await candidates(e.jj, e.change);
            if (!ids.includes(e.id)) {
              throw Error('Change was rewritten or abandoned. Reopen Describe from the graph.');
            }
            const current = await e.jj(['--ignore-working-copy', 'log', '--no-graph', '-r', e.id, '-T', 'description']);
            if (current !== e.description) {
              throw Error('Description changed externally. Reopen Describe from the graph.');
            }
            return ids;
          };
          const before = await verify();
          const result = await writeWithImmutable(e.jj, ['describe', '-r', e.id, '-m', next.toString('utf8')], verify);
          if (result === null) throw Error('Description update canceled.');
          // The operation has succeeded. Keep the editor saved even if the follow-up
          // lookup fails, and disallow further writes until the editor is reopened.
          e.bytes = next;
          e.mtime = Date.now();
          try {
            const after = await candidates(e.jj, e.change);
            const added = after.filter((id) => !before.includes(id));
            const resolved =
              added.length === 1 ? added[0] : added.length === 0 && after.includes(e.id) ? e.id : null;
            if (!resolved || !isNonRootCommitId(resolved)) {
              throw Error('Could not identify rewritten revision.');
            }
            e.id = resolved;
            e.description = await e.jj(['--ignore-working-copy', 'log', '--no-graph', '-r', resolved, '-T', 'description']);
          } catch {
            e.uncertain = true;
          }
          events.fire([{ type: vscode.FileChangeType.Changed, uri }]);
        });
      } catch (err) {
        throw vscode.FileSystemError.Unavailable(formatCliError(err));
      } finally {
        e.saving = false;
      }
    },
    createDirectory() {
      throw vscode.FileSystemError.NoPermissions();
    },
    delete() {
      throw vscode.FileSystemError.NoPermissions();
    },
    rename() {
      throw vscode.FileSystemError.NoPermissions();
    },
  };

  context.subscriptions.push(
    events,
    vscode.workspace.registerFileSystemProvider(scheme, provider, { isCaseSensitive: true, isReadonly: false }),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      if (doc.uri.scheme !== scheme) return;
      // Language changes can close and immediately reopen the same document.
      const key = doc.uri.path;
      setTimeout(() => {
        if (
          !vscode.workspace.textDocuments.some((d) => d.uri.scheme === scheme && d.uri.path === key) &&
          !sessions.get(key)?.saving
        ) {
          sessions.delete(key);
        }
      }, 1000);
    }),
  );

  return async function openDescribe(jj, id, workspaceKey, withWrite) {
    if (!isNonRootCommitId(id)) throw Error('Invalid revision');
    const change = (await jj(['--ignore-working-copy', 'log', '--no-graph', '-r', id, '-T', 'change_id'])).trim();
    if (!/^[a-z]+$/.test(change)) throw Error('Could not determine change ID.');
    if (!(await candidates(jj, change)).includes(id)) {
      throw Error('Revision changed. Refresh and try again.');
    }
    const existing = [...sessions.entries()].find(
      ([, e]) => e.workspaceKey === workspaceKey && e.id === id && !e.uncertain,
    );
    if (existing) {
      const uri = vscode.Uri.from({ scheme, path: existing[0] });
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), { preview: false });
      return;
    }
    const description = await jj(['--ignore-working-copy', 'log', '--no-graph', '-r', id, '-T', 'description']);
    const key = `/Describe ${change.slice(0, 12)}-${randomBytes(3).toString('hex')}.txt`;
    const uri = vscode.Uri.from({ scheme, path: key });
    const now = Date.now();
    sessions.set(key, {
      id,
      change,
      workspaceKey,
      jj,
      withWrite,
      description,
      bytes: Buffer.from(description),
      ctime: now,
      mtime: now,
      saving: false,
      uncertain: false,
    });
    try {
      const doc = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(doc, { preview: false });
    } catch (e) {
      sessions.delete(key);
      throw e;
    }
  };
}
