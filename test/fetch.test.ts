import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { type ExecuteFn, fetchArgs, fetchBranches, parseRemoteHeads } from '../src/fetch';

const rootDir = path.resolve(__dirname, '../..');
const a = 'a'.repeat(40);
const b = 'b'.repeat(40);

test('remote heads preserve full names and deduplicate identical refs', () => {
  assert.deepEqual(
    parseRemoteHeads(`${a}\trefs/heads/z/feature\n${b}\trefs/heads/main\r\n${a}\trefs/heads/z/feature\n`),
    [
      { name: 'main', id: b },
      { name: 'z/feature', id: a },
    ],
  );
  assert.deepEqual(parseRemoteHeads(''), []);
  assert.throws(() => parseRemoteHeads(`${a}\trefs/tags/v1\n`));
  assert.throws(() => parseRemoteHeads(`${a}\trefs/heads/main\n${b}\trefs/heads/main\n`));
});

test('fetch scopes every selected branch and remote exactly', () => {
  assert.deepEqual(fetchArgs('origin', ['main', 'team/feature', 'glob:literal']), [
    'git',
    'fetch',
    '--remote',
    'exact:origin',
    '--branch',
    'exact:main',
    '--branch',
    'exact:team/feature',
    '--branch',
    'exact:glob:literal',
  ]);
  assert.throws(() => fetchArgs('origin', []));
  assert.throws(() => fetchArgs('origin', ['a', 'a']));
  assert.throws(() => fetchArgs('git', ['main']));
});

function fixture(pick: (items: Array<{ name: string }>) => Array<{ name: string }> | undefined) {
  const calls: Array<[string, readonly string[]]> = [];
  let locked = false;
  const ui = {
    workspace: { isTrusted: true },
    ProgressLocation: { Notification: 1 },
    window: {
      showQuickPick: async (items: Array<{ name: string }>, options: { canPickMany?: boolean }) => {
        assert.equal(options.canPickMany, true);
        return pick(items);
      },
      withProgress: async (_: unknown, fn: () => Promise<unknown>) => fn(),
      showInformationMessage: () => {},
    },
  };
  const execute: ExecuteFn = async (program, args) => {
    calls.push([program, args]);
    if (program === 'jj' && args.includes('root')) return { stdout: '.jj/repo/store/git\n' };
    if (program === 'git' && args[1] === 'remote') return { stdout: 'origin\n' };
    if (program === 'git' && args[1] === 'ls-remote') {
      return { stdout: `${a}\trefs/heads/main\n${b}\trefs/heads/team/feature\n` };
    }
    if (program === 'jj' && args.includes('bookmark')) return { stdout: 'main\n' };
    if (program === 'jj' && args.includes('fetch')) {
      assert.equal(locked, true);
      return { stdout: '' };
    }
    throw Error(`Unexpected command ${args.join(' ')}`);
  };
  return {
    calls,
    options: {
      ui: ui as unknown as typeof import('vscode'),
      execute,
      withWrite: async <T>(_: string, fn: () => Promise<T>) => {
        locked = true;
        try {
          return await fn();
        } finally {
          locked = false;
        }
      },
    },
  };
}

test('selective fetch lists live refs using JJ Git backend and fetches selected names in one operation', async () => {
  const { calls, options } = fixture((items) => items.filter((i) => i.name === 'team/feature'));
  assert.equal(await fetchBranches('/repo', options), true);
  assert.ok(
    calls.some(
      ([p, args]) =>
        p === 'git' && args[0].replace(/\\/g, '/').endsWith('/.jj/repo/store/git') && args[1] === 'ls-remote',
    ),
  );
  const fetchCalls = calls.filter(([p, args]) => p === 'jj' && args.includes('fetch'));
  assert.equal(fetchCalls.length, 1);
  assert.deepEqual(fetchCalls[0][1].slice(2), fetchArgs('origin', ['team/feature']));
});

test('multiple selection uses a single fetch; cancellation performs no write', async () => {
  const multi = fixture((items) => items);
  assert.equal(await fetchBranches('/repo', multi.options), true);
  assert.deepEqual(
    multi.calls.find(([p, args]) => p === 'jj' && args.includes('fetch'))![1].slice(2),
    fetchArgs('origin', ['main', 'team/feature']),
  );
  const cancel = fixture(() => undefined);
  assert.equal(await fetchBranches('/repo', cancel.options), false);
  assert.ok(!cancel.calls.some(([p, args]) => p === 'jj' && args.includes('fetch')));
});

test('both graph toolbars share fetch workflow', () => {
  const big = fs.readFileSync(path.join(rootDir, 'src/bigGraph.ts'), 'utf8');
  const miniHost = fs.readFileSync(path.join(rootDir, 'src/miniGraph.ts'), 'utf8');
  const miniWebview = fs.readFileSync(path.join(rootDir, 'src/webview/miniGraph.ts'), 'utf8');
  const p = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  assert.ok(big.includes('id="fetch"') && big.includes('await fetchBranches(cwd'));
  assert.ok(miniWebview.includes("send('fetch', null, [])") && miniHost.includes('await fetchBranches(cwd'));
  assert.ok(
    p.contributes.menus['view/title'].some((m: { command: string }) => m.command === 'jjGraphStudio.mini.title.fetch'),
  );
});

test('large and compact graph toolbars use the same action order', () => {
  const big = fs.readFileSync(path.join(rootDir, 'src/bigGraph.ts'), 'utf8');
  const p = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const expected = ['undo', 'redo', 'merge', 'fetch', 'refresh'];
  const toolbar = big.match(/<div class="history-tools">([\s\S]*?)<\/div>/)![1];
  assert.deepEqual(
    [...toolbar.matchAll(/<button id="([^"]+)"/g)].map((m) => m[1]),
    expected,
  );
  const mini = p.contributes.menus['view/title']
    .filter((m: { command: string }) => m.command.startsWith('jjGraphStudio.mini.title.'))
    .sort((x: { group: string }, y: { group: string }) => Number(x.group.split('@')[1]) - Number(y.group.split('@')[1]));
  assert.deepEqual(
    mini.map((m: { command: string }) => m.command.split('.').pop()),
    expected,
  );
});
