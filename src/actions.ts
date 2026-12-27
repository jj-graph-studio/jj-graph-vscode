import * as vscode from 'vscode';
import {
  formatCliError,
  type GitRunner,
  isCommitId,
  isRootCommitId,
  type JjRunner,
  NETWORK_TIMEOUT,
  readCommitFieldMap,
} from './jjClient';
import { connectedDag } from './shared/graph';
import type { TargetAction, TargetConfirmPayload } from './shared/messages';

export { connectedDag };

export interface AbandonEntry {
  id: string;
  label: string;
}

export interface TargetSelection {
  rev: string;
  label: string;
  relation: string;
}

export type ConfirmAbandonFn = (entries: AbandonEntry[]) => Promise<boolean>;
export type PickSquashFn = (id: string) => Promise<TargetSelection | null>;
export type ConfirmTargetFn = (details: TargetConfirmPayload) => Promise<boolean>;

export interface BatchUi {
  confirmAbandon: ConfirmAbandonFn;
  pickTarget: (ids: string[], action: TargetAction) => Promise<TargetSelection | null>;
  confirmTarget: ConfirmTargetFn;
}

export async function writeWithImmutable(
  jj: JjRunner,
  args: readonly string[],
  verify?: () => Promise<unknown>,
): Promise<string | null> {
  try {
    return await jj(args);
  } catch (e) {
    const message = formatCliError(e);
    if (
      !/immutable/i.test(message) ||
      !/(--ignore-immutable|is immutable|immutable commit|immutable commits)/i.test(message) ||
      /root commit/i.test(message)
    ) {
      throw e;
    }
    const choice = await vscode.window.showWarningMessage(
      'Rewrite immutable commits?',
      {
        modal: true,
        detail:
          message.slice(0, 2000) +
          '\n\nThis may rewrite published history and its descendants. Ignore protection for this operation only?',
      },
      'Ignore Immutable',
    );
    if (choice !== 'Ignore Immutable') return null;
    if (verify) await verify();
    return jj(['--ignore-immutable', ...args]);
  }
}

function pickBookmark(names: readonly string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    const picker = vscode.window.createQuickPick<vscode.QuickPickItem & { name: string }>();
    picker.title = 'Set Bookmark';
    picker.placeholder = 'Select existing bookmark or enter a new name.';
    const existing = new Set(names);
    const items = names.map((name) => ({ label: name, name }));

    function update() {
      const name = picker.value.trim();
      const valid =
        !!name &&
        name === picker.value &&
        !name.startsWith('-') &&
        !/[\s\x00-\x1f\x7f]/.test(name) &&
        !name.includes('@');
      const filtered = items.filter((item) => item.label.toLowerCase().includes(name.toLowerCase()));
      picker.items =
        valid && !existing.has(name)
          ? [...filtered, { label: name, description: 'Create new bookmark', name, alwaysShow: true }]
          : filtered;
      if (name) {
        const exact = picker.items.find((item) => item.name === name);
        if (exact) picker.activeItems = [exact];
      }
    }

    const subscriptions = [
      picker.onDidChangeValue(update),
      picker.onDidAccept(() => {
        const item = picker.selectedItems[0] || picker.activeItems[0];
        if (item) {
          resolve(item.name);
          picker.hide();
        }
      }),
      picker.onDidHide(() => {
        resolve(undefined);
        for (const subscription of subscriptions) subscription.dispose();
        picker.dispose();
      }),
    ];
    update();
    picker.show();
  });
}

export async function runAction(
  jj: JjRunner,
  id: string,
  action: string,
  confirmAbandon?: ConfirmAbandonFn,
  pickSquash?: PickSquashFn,
  confirmSquash?: ConfirmTargetFn,
): Promise<boolean> {
  if (!isCommitId(id)) throw Error('Invalid revision');
  const verify = async () => {
    const exists = (await jj(['--ignore-working-copy', 'log', '--no-graph', '-r', id, '-T', 'commit_id'])).trim();
    if (exists !== id) throw Error('Revision changed. Refresh and try again.');
  };
  await verify();

  switch (action) {
    case 'copy': {
      const change = (await jj(['--ignore-working-copy', 'log', '--no-graph', '-r', id, '-T', 'change_id'])).trim();
      await vscode.env.clipboard.writeText(change);
      return false;
    }
    case 'edit':
      return (await writeWithImmutable(jj, ['edit', id], verify)) !== null;
    case 'squash': {
      if (!pickSquash || !confirmSquash) throw Error('Squash UI unavailable');
      const target = await pickSquash(id);
      if (!target) return false;
      const check = async () => {
        await verify();
        const exists = (
          await jj(['--ignore-working-copy', 'log', '--no-graph', '-r', target.rev, '-T', 'commit_id'])
        ).trim();
        if (exists !== target.rev) throw Error('Destination changed. Refresh and try again.');
      };
      await check();
      const [descriptions, sourceLabelRaw] = await Promise.all([
        readCommitFieldMap(jj, [id, target.rev], 'description'),
        jj(['--ignore-working-copy', 'log', '--no-graph', '-r', id, '-T', 'change_id.short()']),
      ]);
      const sourceMessage = (descriptions.get(id) ?? '').trimEnd();
      const targetMessage = (descriptions.get(target.rev) ?? '').trimEnd();
      const message = [targetMessage, sourceMessage].filter(Boolean).join('\n\n');
      if (
        !(await confirmSquash({
          source: id,
          target: target.rev,
          sourceLabel: sourceLabelRaw.trim(),
          targetLabel: target.label,
          sourceDescription: sourceMessage.split('\n')[0],
          targetDescription: targetMessage.split('\n')[0],
          relation: target.relation,
        }))
      ) {
        return false;
      }
      await check();
      return (await writeWithImmutable(jj, ['squash', '--from', id, '--into', target.rev, '-m', message], check)) !== null;
    }
    case 'duplicate':
      return (await writeWithImmutable(jj, ['duplicate', id], verify)) !== null;
    case 'child':
      return (await writeWithImmutable(jj, ['new', id], verify)) !== null;
    case 'before':
      return (await writeWithImmutable(jj, ['new', '--insert-before', id], verify)) !== null;
    case 'after':
      return (await writeWithImmutable(jj, ['new', '--insert-after', id], verify)) !== null;
    case 'bookmark': {
      const raw = await jj(['--ignore-working-copy', 'bookmark', 'list', '-T', 'if(!remote, name ++ "\n", "")']);
      const names = [...new Set(raw.split('\n').filter(Boolean))].sort((a, b) => a.localeCompare(b));
      const name = await pickBookmark(names);
      if (!name) return false;
      await verify();
      return (await writeWithImmutable(jj, ['bookmark', 'set', '--allow-backwards', '-r', id, '--', name], verify)) !== null;
    }
    case 'abandon': {
      if (!confirmAbandon) throw Error('Abandon confirmation unavailable');
      const revset = `(${id})::`;
      const parse = (raw: string): AbandonEntry[] =>
        raw
          .split('\x1e')
          .filter(Boolean)
          .map((x) => {
            const i = x.indexOf('\x1f');
            return { id: x.slice(0, i), label: x.slice(i + 1) };
          });
      const template = 'commit_id ++ "\\x1f" ++ change_id.short() ++ " " ++ description.first_line() ++ "\\x1e"';
      const entries = parse(await jj(['--ignore-working-copy', 'log', '--no-graph', '-r', revset, '-T', template]));
      if (!entries.length || !entries.every((e) => isCommitId(e.id)) || !entries.some((e) => e.id === id)) {
        throw Error('Could not determine descendants safely');
      }
      if (!(await confirmAbandon(entries))) return false;
      const verifyDescendants = async () => {
        const now = parse(await jj(['--ignore-working-copy', 'log', '--no-graph', '-r', revset, '-T', template]));
        if (now.map((e) => e.id).sort().join(' ') !== entries.map((e) => e.id).sort().join(' ')) {
          throw Error('Descendants changed. Refresh and confirm again.');
        }
      };
      await verifyDescendants();
      return (await writeWithImmutable(jj, ['abandon', entries.map((e) => e.id).join('|')], verifyDescendants)) !== null;
    }
    default:
      throw Error('Unknown action');
  }
}

export function validBookmarkName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= 1024 &&
    !/[\s\x00-\x1f\x7f@]/.test(name) &&
    !name.startsWith('-')
  );
}

export async function runBookmarkAction(
  jj: JjRunner,
  id: string,
  name: string,
  remote: string | null,
  action: string,
  git: GitRunner,
): Promise<boolean> {
  if (
    !isCommitId(id) ||
    !validBookmarkName(name) ||
    (remote !== null && (!validBookmarkName(remote) || remote === 'git'))
  ) {
    throw Error('Invalid bookmark');
  }
  const symbol = remote ? `${name}@${remote}` : name;
  const verify = async () => {
    const template = remote
      ? 'remote_bookmarks.map(|b| b.name() ++ "@" ++ b.remote()).join(" ")'
      : 'local_bookmarks.map(|b| b.name()).join(" ")';
    const refs = (await jj(['--ignore-working-copy', 'log', '--no-graph', '-r', id, '-T', template])).trim().split(/\s+/);
    if (!refs.includes(symbol)) throw Error('Bookmark moved or no longer exists. Refresh and try again.');
  };
  await verify();

  if (action === 'copy') {
    await vscode.env.clipboard.writeText(symbol);
    return false;
  }
  if (action === 'child' || action === 'edit') return runAction(jj, id, action);

  if (remote) {
    if (action === 'delete') {
      const choice = await vscode.window.showWarningMessage(
        `Delete remote branch ${remote}/${name}?`,
        {
          modal: true,
          detail:
            'This deletes the branch on the remote Git server now. The local bookmark is preserved. JJ Undo cannot restore the remote branch.',
        },
        'Delete Remote',
      );
      if (choice !== 'Delete Remote') return false;
      await verify();
      const root = (await jj(['--ignore-working-copy', 'git', 'root'])).trim();
      const gitRun: GitRunner = (args, opts) => git(['--git-dir', root, ...args], opts);
      const ref = `refs/heads/${name}`;
      await gitRun(['check-ref-format', ref]);
      const urls = (await gitRun(['remote', 'get-url', '--push', '--all', remote]))
        .split(/\r?\n/)
        .filter(Boolean);
      if (urls.length !== 1) throw Error(`Expected exactly one push URL for ${remote}`);
      const tracked = (
        await jj(['--ignore-working-copy', 'bookmark', 'list', '--tracked', '-T', 'if(remote, name ++ "@" ++ remote ++ "\\n", "")'])
      )
        .split(/\r?\n/)
        .includes(symbol);
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Deleting ${remote}/${name}` },
        async () => {
          // Push to the URL rather than the named remote so Git does not update its
          // tracking ref before JJ can untrack it. Lease protects against stale graph data.
          await gitRun(['push', `--force-with-lease=${ref}:${id}`, '--', urls[0], `:${ref}`], {
            timeout: NETWORK_TIMEOUT,
          });
          try {
            if (tracked) await jj(['bookmark', 'untrack', '--', symbol]);
            await jj(
              ['--config', 'git.abandon-unreachable-commits=false', 'git', 'fetch', '--remote', `exact:${remote}`, '--branch', `exact:${name}`],
              { timeout: NETWORK_TIMEOUT },
            );
          } catch (e) {
            vscode.window.showWarningMessage(
              `Remote branch deleted, but JJ synchronization failed. Fetch or refresh manually: ${formatCliError(e)}`,
            );
          }
        },
      );
      return true;
    }

    if (action !== 'track' && action !== 'untrack') throw Error('Invalid remote bookmark action');
    const tracked = (
      await jj(['--ignore-working-copy', 'bookmark', 'list', '--tracked', '-T', 'if(remote, name ++ "@" ++ remote ++ "\\n", "")'])
    )
      .split(/\r?\n/)
      .includes(symbol);
    if ((action === 'track' && tracked) || (action === 'untrack' && !tracked)) {
      vscode.window.showInformationMessage(`${symbol}${tracked ? ' is already tracked.' : ' is not tracked.'}`);
      return false;
    }
    if (action === 'track') {
      const choice = await vscode.window.showWarningMessage(
        `Track ${symbol}?`,
        { modal: true, detail: 'This may create or update the local bookmark of the same name.' },
        'Track',
      );
      if (choice !== 'Track') return false;
    }
    await verify();
    await jj(['bookmark', action, '--', symbol]);
    return true;
  }

  switch (action) {
    case 'rename': {
      const next = await vscode.window.showInputBox({
        prompt: 'Rename bookmark',
        value: name,
        validateInput: (value) => (validBookmarkName(value) ? undefined : 'Enter a valid bookmark name'),
      });
      if (!next || next === name) return false;
      await verify();
      await jj(['bookmark', 'rename', '--', name, next]);
      return true;
    }
    case 'delete': {
      const choice = await vscode.window.showWarningMessage(
        `Delete bookmark ${name}?`,
        {
          modal: true,
          detail: 'The commits are not abandoned. A later push may also delete the tracked remote bookmark.',
        },
        'Delete Bookmark',
      );
      if (choice !== 'Delete Bookmark') return false;
      await verify();
      await jj(['bookmark', 'delete', '--', `exact:${name}`]);
      return true;
    }
    case 'push': {
      const remotes = [
        ...new Set(
          (await jj(['--ignore-working-copy', 'git', 'remote', 'list']))
            .split(/\r?\n/)
            .map((line) => line.trim().split(/\s+/)[0])
            .filter(Boolean),
        ),
      ];
      if (!remotes.length) {
        vscode.window.showInformationMessage('No Git remotes configured.');
        return false;
      }
      const dest = await vscode.window.showQuickPick(
        remotes.sort((a, b) => (a === 'origin' ? -1 : b === 'origin' ? 1 : a.localeCompare(b))),
        { title: `Push ${name}`, placeHolder: 'Select remote' },
      );
      if (!dest) return false;
      const choice = await vscode.window.showWarningMessage(
        `Push ${name} to ${dest}?`,
        {
          modal: true,
          detail: 'Updates this remote bookmark only. This may rewrite its history if the local bookmark has moved backwards.',
        },
        'Push',
      );
      if (choice !== 'Push') return false;
      await verify();
      const args = ['git', 'push', '--remote', dest, '--bookmark', `exact:${name}`];
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Pushing ${name} to ${dest}` },
        () => jj(args, { timeout: NETWORK_TIMEOUT }),
      );
      return true;
    }
    default:
      throw Error('Unknown bookmark action');
  }
}

export async function runBatch(
  jj: JjRunner,
  ids: readonly string[],
  action: string,
  ui: BatchUi,
): Promise<boolean> {
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    ids.length > 500 ||
    new Set(ids).size !== ids.length ||
    ids.some((id) => !isCommitId(id) || isRootCommitId(id))
  ) {
    throw Error('Invalid selection');
  }

  const revset = ids.join('|');
  const read = async () => {
    const raw = await jj([
      '--ignore-working-copy',
      'log',
      '--no-graph',
      '-r',
      revset,
      '-T',
      'commit_id ++ "\\x1f" ++ parents.map(|p| p.commit_id()).join(" ") ++ "\\x1f" ++ change_id.short() ++ "\\x1f" ++ description.first_line() ++ "\\x1e"',
    ]);
    return raw
      .split('\x1e')
      .filter(Boolean)
      .map((row) => {
        const [id, parents, change, ...desc] = row.split('\x1f');
        return {
          id,
          parents: (parents || '').split(' ').filter(Boolean),
          change,
          description: desc.join('\x1f'),
        };
      });
  };
  const verify = async () => {
    const rows = await read();
    if (rows.length !== ids.length || ids.some((id) => !rows.some((r) => r.id === id))) {
      throw Error('Selection changed. Refresh and try again.');
    }
    return rows;
  };
  const rows = await verify();

  if (action === 'duplicate') {
    const check = async () => {
      const current = await verify();
      if (!connectedDag(current, ids)) throw Error('Select connected changes to duplicate.');
      const gap = (
        await jj([
          '--ignore-working-copy',
          'log',
          '--no-graph',
          '-r',
          `((${revset})::(${revset})) ~ (${revset})`,
          '-n',
          '1',
          '-T',
          'commit_id',
        ])
      ).trim();
      if (gap) throw Error('Selection has missing intermediate changes. Include them before duplicating.');
    };
    await check();
    return (await writeWithImmutable(jj, ['duplicate', revset], check)) !== null;
  }

  if (action === 'merge') {
    if (ids.length < 2) throw Error('Select at least two parents.');
    // Preserve explicit parent order rather than a revset union.
    return (await writeWithImmutable(jj, ['new', ...ids], verify)) !== null;
  }

  if (action === 'abandon') {
    const template = 'commit_id ++ "\\x1f" ++ change_id.short() ++ " " ++ description.first_line() ++ "\\x1e"';
    const readDesc = async (): Promise<AbandonEntry[]> =>
      (await jj(['--ignore-working-copy', 'log', '--no-graph', '-r', `(${revset})::`, '-T', template]))
        .split('\x1e')
        .filter(Boolean)
        .map((row) => {
          const i = row.indexOf('\x1f');
          return { id: row.slice(0, i), label: row.slice(i + 1) };
        });
    const entries = await readDesc();
    if (
      !entries.length ||
      entries.some((e) => !isCommitId(e.id) || isRootCommitId(e.id)) ||
      ids.some((id) => !entries.some((e) => e.id === id))
    ) {
      throw Error('Could not determine descendants safely');
    }
    if (!(await ui.confirmAbandon(entries))) return false;
    const check = async () => {
      await verify();
      const now = await readDesc();
      if (now.map((e) => e.id).sort().join(' ') !== entries.map((e) => e.id).sort().join(' ')) {
        throw Error('Descendants changed. Refresh and confirm again.');
      }
    };
    await check();
    return (await writeWithImmutable(jj, ['abandon', entries.map((e) => e.id).join('|')], check)) !== null;
  }

  if (action !== 'squash' && action !== 'rebase' && action !== 'rebaseTree') {
    throw Error('Unknown batch action');
  }
  if (action === 'rebaseTree' && ids.length !== 1) {
    throw Error('Select exactly one source for subtree rebase.');
  }

  const target = await ui.pickTarget([...ids], action);
  if (!target) return false;

  const readDescendants = async () =>
    (await jj(['--ignore-working-copy', 'log', '--no-graph', '-r', `(${ids[0]})::`, '-T', 'commit_id ++ "\\n"']))
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .sort();

  let descendants: string[] | null = null;
  const check = async () => {
    await verify();
    if (!isCommitId(target.rev) || ids.includes(target.rev) || (action === 'squash' && isRootCommitId(target.rev))) {
      throw Error('Invalid destination');
    }
    const exists = (
      await jj(['--ignore-working-copy', 'log', '--no-graph', '-r', target.rev, '-T', 'commit_id'])
    ).trim();
    if (exists !== target.rev) throw Error('Destination changed. Refresh and try again.');
    if (action === 'rebaseTree') {
      const current = await readDescendants();
      if (!current.includes(ids[0]) || current.some((id) => !isCommitId(id))) {
        throw Error('Could not determine descendants.');
      }
      if (current.includes(target.rev)) {
        throw Error('Cannot move a change onto its own descendant.');
      }
      if (descendants && descendants.join(' ') !== current.join(' ')) {
        throw Error('Descendants changed. Drag and confirm again.');
      }
      descendants = current;
    }
  };
  await check();

  // Single JJ call to fetch all descriptions instead of N+1 subprocesses.
  const descMap = await readCommitFieldMap(jj, [target.rev, ...rows.map((r) => r.id)], 'description');
  const targetMessage = (descMap.get(target.rev) ?? '').trimEnd();
  const descriptions = [...rows].reverse().map((r) => (descMap.get(r.id) ?? '').trimEnd());
  const sourceDescription =
    rows.length === 1
      ? rows[0].description
      : rows.map((r) => r.description || '(empty description)').join(' · ');

  if (
    !(await ui.confirmTarget({
      action,
      source: ids[0],
      sources: [...ids],
      descendants: descendants || undefined,
      target: target.rev,
      sourceLabel: rows.length === 1 ? rows[0].change : `${rows.length} changes`,
      targetLabel: target.label,
      sourceDescription,
      targetDescription: targetMessage.split('\n')[0],
      relation: target.relation,
    }))
  ) {
    return false;
  }

  await check();
  const args =
    action === 'squash'
      ? ['squash', '--from', revset, '--into', target.rev, '-m', [targetMessage, ...descriptions].filter(Boolean).join('\n\n')]
      : ['rebase', action === 'rebaseTree' ? '-s' : '-r', revset, '-d', target.rev];
  return (await writeWithImmutable(jj, args, check)) !== null;
}
