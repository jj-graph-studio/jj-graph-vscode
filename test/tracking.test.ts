import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import test from 'node:test';

const rootDir = path.resolve(__dirname, '../..');
const modAny = Module as unknown as { _load: (name: string, ...args: unknown[]) => unknown };
const original = modAny._load;
let scm: typeof import('../src/scm');
try {
  modAny._load = function (name: string, ...args: unknown[]) {
    if (name === 'vscode') return {};
    return original.call(this, name, ...args);
  };
  scm = require('../src/scm');
} finally {
  modAny._load = original;
}

const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));

test('tracking menus: only Untrack in Changes, both actions in Explorer', () => {
  const menus = pkg.contributes.menus;
  const filter = (items: Array<{ command: string; when?: string }>) =>
    items.filter((x) => /\.(untrack|track)$/.test(x.command));
  assert.deepEqual(
    filter(menus['scm/resourceState/context']).map((x) => x.command),
    ['jjGraphStudio.scm.untrack'],
  );
  assert.match(filter(menus['scm/resourceState/context'])[0].when ?? '', /scmResourceGroup == changes/);
  assert.deepEqual(
    filter(menus['explorer/context']).map((x) => x.command),
    ['jjGraphStudio.scm.track', 'jjGraphStudio.scm.untrack'],
  );
});

test('tracking uses exact file selectors and refuses repository metadata', () => {
  assert.deepEqual(scm.trackingArgs('track', 'a [b]*.txt'), ['file', 'track', '--', 'file:"a [b]*.txt"']);
  assert.deepEqual(scm.trackingArgs('untrack', '-x'), ['file', 'untrack', '--', 'file:"-x"']);
  assert.throws(() => scm.trackingArgs('untrack', '.jj/repo/store'));
});

function fixture(initial: boolean, { fail = false, ignored = false, confirm = false } = {}) {
  let state = initial;
  const calls: unknown[] = [];
  return {
    calls,
    tracked: async () => state,
    verify: async () => {
      calls.push('verify');
    },
    confirmIgnored: async () => {
      calls.push('confirm');
      return confirm;
    },
    write: async (args: readonly string[]) => {
      calls.push(args);
      if (fail) throw Error('not ignored');
      if (!ignored || args.includes('--include-ignored')) state = args[1] === 'track';
      return '';
    },
  };
}

test('untrack calls native JJ without editing ignore rules', async () => {
  const f = fixture(true);
  assert.deepEqual(await scm.changeTracking('untrack', 'a', f), { changed: true });
  assert.deepEqual(f.calls, ['verify', ['file', 'untrack', '--', 'file:"a"']]);
});

test('native refusal is explained and no alternative write is attempted', async () => {
  const f = fixture(true, { fail: true });
  await assert.rejects(scm.changeTracking('untrack', 'a', f), /No ignore rules were changed/);
  assert.equal(f.calls.length, 2);
});

test('ignored tracking requires explicit confirmation', async () => {
  const f = fixture(false, { ignored: true });
  assert.deepEqual(await scm.changeTracking('track', 'a', f), { changed: false });
  assert.equal(f.calls.length, 3);
  const g = fixture(false, { ignored: true, confirm: true });
  assert.deepEqual(await scm.changeTracking('track', 'a', g), { changed: true });
  assert.deepEqual(g.calls.at(-1), ['file', 'track', '--include-ignored', '--', 'file:"a"']);
});

test('already tracked file is a no-op', async () => {
  const f = fixture(true);
  assert.deepEqual(await scm.changeTracking('track', 'a', f), { changed: false, already: true });
  assert.deepEqual(f.calls, ['verify']);
});

test('package.json uses workspace activation and declares executable settings', () => {
  assert.deepEqual(pkg.extensionKind, ['workspace']);
  assert.ok(pkg.activationEvents.includes('workspaceContains:**/.jj'));
  assert.ok(!pkg.activationEvents.includes('onStartupFinished'));
  assert.equal(pkg.contributes.configuration.properties['jjGraphStudio.executablePath'].default, 'jj');
  assert.equal(pkg.contributes.configuration.properties['jjGraphStudio.gitPath'].default, 'git');
});
