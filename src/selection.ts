import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify, TextDecoder } from 'node:util';
import type * as vscodeType from 'vscode';
import {
  formatCliError,
  getGitExecutable,
  hasDirtyRepoFiles,
  isCommitId,
  runJj,
  runJjBuffer,
} from './jjClient';
import { checkedFile, runTool } from './selectionTool';

export { runTool };

const exec = promisify(execFile);
const splitLines = (s: string): string[] => s.match(/[^\n]*\n|[^\n]+$/g) || [];
const decodeUtf8 = (bytes: Uint8Array): string =>
  new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);

export interface LineRange {
  start: number;
  end: number;
}

export function selectedText(
  before: string,
  after: string,
  patch: string,
  ranges: readonly LineRange[],
): { text: string; count: number } {
  const a = splitLines(before);
  const b = splitLines(after);
  const hunks: Array<{ old: number; n: number; next: number; m: number }> = [];
  for (const match of patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    const n = Number(match[2] ?? 1);
    const m = Number(match[4] ?? 1);
    const old = Number(match[1]) - (n ? 1 : 0);
    const next = Number(match[3]) - (m ? 1 : 0);
    if (old < 0 || next < 0 || old + n > a.length || next + m > b.length) {
      throw Error('Invalid diff range.');
    }
    hunks.push({ old, n, next, m });
  }
  if (!hunks.length) throw Error('No supported text changes.');

  let pos = 0;
  const full: string[] = [];
  const result: string[] = [];
  let count = 0;

  for (const h of hunks) {
    if (h.old < pos) throw Error('Overlapping diff ranges.');
    const unchanged = a.slice(pos, h.old);
    full.push(...unchanged, ...b.slice(h.next, h.next + h.m));
    result.push(...unchanged);

    const selected = Array.from({ length: h.m }, (_, i) =>
      ranges.some((r) => h.next + i >= r.start && h.next + i < r.end),
    );
    const picked = selected.filter(Boolean).length;

    if (!h.m) {
      // A deletion has no right-hand line. Select across its insertion point,
      // not merely an adjacent changed line.
      const chosen = ranges.some((r) => r.start < h.next && r.end > h.next);
      if (chosen) count++;
      else result.push(...a.slice(h.old, h.old + h.n));
    } else if (!picked) {
      result.push(...a.slice(h.old, h.old + h.n));
    } else if (picked === h.m) {
      result.push(...b.slice(h.next, h.next + h.m));
      count++;
    } else if (h.n === h.m) {
      // Same-size replacement: pair corresponding lines.
      for (let i = 0; i < h.m; i++) result.push(selected[i] ? b[h.next + i] : a[h.old + i]);
      count++;
    } else {
      // Like VS Code stage-selected-ranges, unequal replacements remove the
      // original block and introduce only the chosen new lines.
      for (let i = 0; i < h.m; i++) if (selected[i]) result.push(b[h.next + i]);
      count++;
    }
    pos = h.old + h.n;
  }

  full.push(...a.slice(pos));
  result.push(...a.slice(pos));
  if (full.join('') !== after) throw Error('Diff does not match the current file.');
  if (!count) throw Error('Select at least one changed line on the right side.');
  return { text: result.join(''), count };
}

interface SelectionInfo {
  root: string;
  rev: string;
  p: string;
  empty?: boolean;
}

export function registerSelection(
  context: vscodeType.ExtensionContext,
  onChanged: (root: string) => void = () => {},
): void {
  const vscode = require('vscode') as typeof vscodeType;
  const { safePath, isRevisionScheme, workingDiffPairs } = require('./diff') as typeof import('./diff');
  const { writeWithImmutable } = require('./actions') as typeof import('./actions');
  const { repository } = require('./repository') as typeof import('./repository');

  let busy = false;
  let lastSelection: { tab: vscodeType.Tab; editor: vscodeType.TextEditor } | null = null;

  const activeTab = () => vscode.window.tabGroups.activeTabGroup.activeTab;

  function candidatePairs(tab: vscodeType.Tab | undefined): Array<{ original?: vscodeType.Uri; modified?: vscodeType.Uri }> {
    if (!tab) return [];
    const input = tab.input as
      | vscodeType.TabInputTextDiff
      | { textDiffs?: Array<{ original?: vscodeType.Uri; modified?: vscodeType.Uri }> }
      | undefined;
    if (input instanceof vscode.TabInputTextDiff) return [input];
    return [...(Array.isArray(input?.textDiffs) ? input.textDiffs : []), ...workingDiffPairs(tab)];
  }

  function workingPair(pair: { original?: vscodeType.Uri; modified?: vscodeType.Uri }): boolean {
    return isRevisionScheme(pair.original?.scheme) && pair.modified?.scheme === 'file';
  }

  function target(
    editor: vscodeType.TextEditor | undefined = vscode.window.activeTextEditor,
    tab: vscodeType.Tab | undefined = activeTab(),
  ): { editor: vscodeType.TextEditor; info: SelectionInfo } | null {
    if (!editor || !tab || editor.document.uri.scheme !== 'file') return null;
    const uri = editor.document.uri.toString();
    const pairs = [
      ...new Map(
        candidatePairs(tab)
          .filter((pair) => workingPair(pair) && pair.modified?.toString() === uri)
          .map((pair) => [pair.original!.toString(), pair]),
      ).values(),
    ];
    if (pairs.length !== 1) return null;
    let info: SelectionInfo;
    try {
      info = JSON.parse(pairs[0].original!.query) as SelectionInfo;
    } catch {
      return null;
    }
    if (!info || !isCommitId(info.rev) || typeof info.root !== 'string' || typeof info.p !== 'string') {
      return null;
    }
    try {
      if (vscode.Uri.file(safePath(info.root, info.p)).toString() !== uri) return null;
    } catch {
      return null;
    }
    return { editor, info };
  }

  function update() {
    const tab = activeTab();
    const t = target();
    const multi = !!tab && !(tab.input instanceof vscode.TabInputTextDiff) && candidatePairs(tab).some(workingPair);
    void vscode.commands.executeCommand('setContext', 'jjGraphStudio.selectionDiff', !!t);
    void vscode.commands.executeCommand('setContext', 'jjGraphStudio.workingMultiDiff', multi);
  }

  function selectionChanged(event: vscodeType.TextEditorSelectionChangeEvent) {
    const tab = activeTab();
    const editor = event.textEditor;
    // The selected embedded editor may be published before activeTextEditor.
    lastSelection = target(editor, tab) ? { tab: tab!, editor } : null;
    const multi = !!tab && !(tab.input instanceof vscode.TabInputTextDiff) && candidatePairs(tab).some(workingPair);
    void vscode.commands.executeCommand('setContext', 'jjGraphStudio.selectionDiff', !!lastSelection);
    void vscode.commands.executeCommand('setContext', 'jjGraphStudio.workingMultiDiff', multi);
  }

  function commandTarget(uri: vscodeType.Uri | undefined) {
    const tab = activeTab();
    const editor = vscode.window.activeTextEditor;
    const requested = uri && typeof uri.scheme === 'string' ? uri.toString() : null;
    if (requested && uri!.scheme !== 'file') return null;
    if (editor && (!requested || editor.document.uri.toString() === requested)) {
      const t = target(editor, tab);
      if (t) return t;
    }
    const saved = lastSelection;
    if (requested && saved && saved.tab === tab && saved.editor.document.uri.toString() === requested) {
      const t = target(saved.editor, tab);
      if (t) return t;
    }
    if (requested) {
      const matching = (vscode.window.visibleTextEditors || [])
        .filter((e) => e.document.uri.toString() === requested && e.selections.some((s) => !s.isEmpty))
        .map((e) => target(e, tab))
        .filter((x): x is { editor: vscodeType.TextEditor; info: SelectionInfo } => x !== null);
      if (matching.length === 1) return matching[0];
    }
    return null;
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('jjGraphStudio.selection.refreshContext', update),
    vscode.window.onDidChangeActiveTextEditor(update),
    vscode.window.onDidChangeTextEditorSelection(selectionChanged),
    vscode.window.tabGroups.onDidChangeTabs(update),
    vscode.window.tabGroups.onDidChangeTabGroups(update),
  );
  update();

  async function move(kind: 'before' | 'after', uri: vscodeType.Uri | undefined) {
    if (busy || !vscode.workspace.isTrusted) return;
    const t = commandTarget(uri);
    if (!t) {
      vscode.window.showWarningMessage(
        'Cannot identify the selected JJ diff. Reopen Working Copy Changes and select the modified lines again.',
      );
      return;
    }
    const { editor, info } = t;
    const doc = editor.document;
    const root = info.root;
    const p = info.p;
    const ranges = editor.selections
      .filter((s) => !s.isEmpty)
      .map((s) => ({ start: s.start.line, end: s.end.line + (s.end.character > 0 ? 1 : 0) }))
      .filter((r) => r.end > r.start);
    if (!ranges.length) {
      vscode.window.showInformationMessage('Select the changed lines first.');
      return;
    }

    busy = true;
    let dir: string | undefined;
    let release: (() => void) | undefined;
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    const jjText = (args: readonly string[]) => runJj(root, args, { timeout: 30_000, env });
    const jjBuf = (args: readonly string[]) => runJjBuffer(root, args, { timeout: 30_000, env });

    try {
      release = await repository.acquire(root);
      const id = (await jjText(['log', '--no-graph', '-r', '@', '-T', 'commit_id'])).trim();
      if (!isCommitId(id)) throw Error('Could not determine the working copy.');
      const readParent = async () =>
        (await jjText(['--ignore-working-copy', 'log', '--no-graph', '-r', id, '-T', 'parents.map(|p| p.commit_id()).join(" ")'])).trim();
      if ((await readParent()) !== info.rev) {
        throw Error('Only current single-parent working-copy diffs are supported. Reopen the diff.');
      }
      const conflicted = (await jjText(['--ignore-working-copy', 'log', '--no-graph', '-r', id, '-T', 'if(conflict, "1", "0")'])).trim();
      if (conflicted !== '0') throw Error('Resolve conflicts before moving selected changes.');
      const file = await checkedFile(root, p);
      const added = info.empty === true;
      const fileset = `file:${JSON.stringify(p)}`;
      if (added) {
        const existing = await jjText(['--ignore-working-copy', 'file', 'list', '-r', info.rev, '-T', 'path ++ "\\x1e"', '--', fileset]);
        if (existing.length) throw Error('The original file exists. Reopen the diff.');
      }
      const parentBytes = added
        ? Buffer.alloc(0)
        : await jjBuf(['--ignore-working-copy', 'file', 'show', '-r', info.rev, '--', fileset]);
      const currentBytes = await jjBuf(['--ignore-working-copy', 'file', 'show', '-r', id, '--', fileset]);
      const before = decodeUtf8(parentBytes);
      const after = decodeUtf8(currentBytes);
      if (
        before.includes('\0') ||
        after.includes('\0') ||
        !Buffer.from(before).equals(parentBytes) ||
        !Buffer.from(after).equals(currentBytes)
      ) {
        throw Error('Only UTF-8 text files are supported.');
      }
      if (doc.isDirty || doc.getText() !== after || !(await fs.readFile(file)).equals(currentBytes)) {
        throw Error('Save and reopen the current diff first.');
      }

      const verify = async () => {
        if (
          (await jjText(['log', '--no-graph', '-r', '@', '-T', 'commit_id'])).trim() !== id ||
          (await readParent()) !== info.rev ||
          doc.isDirty ||
          doc.getText() !== after ||
          !(await fs.readFile(file)).equals(currentBytes)
        ) {
          throw Error('Working copy changed. Reopen the diff and select again.');
        }
        if (hasDirtyRepoFiles(vscode, root)) throw Error('Save all files in this repository first.');
      };
      await verify();

      dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jj-graph-selection-'));
      const left = path.join(dir, 'before');
      const right = path.join(dir, 'after');
      await fs.writeFile(left, parentBytes, { mode: 0o600 });
      await fs.writeFile(right, currentBytes, { mode: 0o600 });

      let patch = '';
      try {
        patch = (
          await exec(
            getGitExecutable(),
            [
              'diff',
              '--no-index',
              '--no-ext-diff',
              '--no-textconv',
              '--no-color',
              '--no-indent-heuristic',
              '--diff-algorithm=myers',
              '--unified=0',
              '--text',
              '--',
              left,
              right,
            ],
            { cwd: dir, maxBuffer: 16 * 1024 * 1024, timeout: 15_000 },
          )
        ).stdout;
      } catch (e: unknown) {
        const err = e as { code?: number; stdout?: string };
        if (err.code !== 1) throw e;
        patch = err.stdout ?? '';
      }

      const plan = selectedText(before, after, patch, ranges);
      await verify();
      const planFile = path.join(dir, 'selection.json');
      await fs.writeFile(
        planFile,
        JSON.stringify({
          path: p,
          added,
          before: parentBytes.toString('base64'),
          after: currentBytes.toString('base64'),
          selected: Buffer.from(plan.text).toString('base64'),
        }),
        { mode: 0o600 },
      );

      let node: string | undefined;
      for (const candidate of [...new Set([process.execPath, 'node'])]) {
        try {
          const { stdout } = await exec(candidate, ['-p', 'process.versions.node'], { env, timeout: 5000 });
          if (/^\d+\.\d+\.\d+/.test(stdout.trim())) {
            node = candidate;
            break;
          }
        } catch {
          // Try next candidate.
        }
      }
      if (!node) throw Error('A compatible Node.js executable is required for selected changes.');

      const toolScript = path.join(__dirname, 'selectionTool.js');
      const key = 'merge-tools.jj-graph-selection.';
      const args = [
        '--config',
        `${key}program=${JSON.stringify(node)}`,
        '--config',
        `${key}edit-args=${JSON.stringify([toolScript, planFile, '$left', '$right'])}`,
        'squash',
        '--from',
        id,
        kind === 'before' ? '--insert-before' : '--insert-after',
        id,
        '--keep-emptied',
        '-m',
        '',
        '--tool',
        'jj-graph-selection',
        '--',
        fileset,
      ];
      await verify();
      const done = await writeWithImmutable(jjText, args, verify);
      if (done !== null) {
        await fs.access(`${planFile}.applied`);
        onChanged(root);
      }
    } catch (e) {
      vscode.window.showErrorMessage(`JJ Selected Changes: ${formatCliError(e)}`);
    } finally {
      release?.();
      busy = false;
      if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      update();
    }
  }

  for (const kind of ['before', 'after'] as const) {
    context.subscriptions.push(
      vscode.commands.registerCommand(`jjGraphStudio.selection.${kind}`, (uri: vscodeType.Uri | undefined) =>
        move(kind, uri),
      ),
    );
  }
}
