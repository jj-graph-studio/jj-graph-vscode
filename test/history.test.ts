import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import test from 'node:test';

const rootDir = path.resolve(__dirname, '../..');
const modAny = Module as unknown as { _load: (name: string, ...args: unknown[]) => unknown };
const original = modAny._load;
let h: typeof import('../src/history');
let bigGraphMod: typeof import('../src/bigGraph');
try {
  modAny._load = function (name: string, ...args: unknown[]) {
    if (name === 'vscode') return {};
    return original.call(this, name, ...args);
  };
  h = require('../src/history');
  bigGraphMod = require('../src/bigGraph');
} finally {
  modAny._load = original;
}

const a = 'a'.repeat(40);
const b = 'b'.repeat(40);
const c = 'c'.repeat(40);

test('parse evolution uses predecessor edges, not chronological adjacency', () => {
  const rows = h.parseEvolution(
    `${a}\x1f${b} ${c}\x1f2026-12-03 01:00:00\x1fchange\x1fsquash\x1e${b}\x1f\x1f2026-12-02 10:00:00\x1fchange\x1fsnapshot\x1e`,
  );
  assert.deepEqual(rows[0].parents, [b, c]);
  assert.deepEqual(rows[1].parents, []);
  assert.throws(() => h.parseEvolution('bad\x1f\x1fdate\x1fchange\x1fop\x1e'));
});

test('file history uses literal exact path and no graph', async () => {
  let args: readonly string[] = [];
  const found = await h.fileHistoryIds(async (a0) => {
    args = a0;
    return `${a}\n${b}\n`;
  }, 'a [b]*.txt');
  assert.deepEqual(found, [a, b]);
  assert.equal(args.at(-1), 'file:"a [b]*.txt"');
  assert.ok(args.includes('--no-graph'));
});

test('split rejects changed parents before any mutation', async () => {
  const jj = async (args: readonly string[]) => {
    assert.ok(args.includes('log'));
    const id = args[args.indexOf('-r') + 1];
    return `${id}\x1fchange\x1f${id === a ? b : c}\x1f0`;
  };
  await assert.rejects(h.checkSplit(jj, a, b), /identical single parents/);
});

test('parseBigGraphRows preserves descriptions containing unit separator characters', () => {
  const raw = `${a}\x1fchg123\x1f${b}\x1fAlice\x1f2026-12-27 10:00\x1fmain\x1fmain@origin\x1f@\x1f0\x1f1\x1ftitle\x1fwith\x1fsep\x1e`;
  const rows = bigGraphMod.parseBigGraphRows(raw);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, a);
  assert.equal(rows[0].author, 'Alice');
  assert.equal(rows[0].bookmarks, 'main');
  assert.equal(rows[0].resolvedConflict, true);
  assert.equal(rows[0].description, 'title\x1fwith\x1fsep');
});

test('history commands are present in expected menus', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const menus = pkg.contributes.menus;
  assert.ok(menus['explorer/context'].some((x: { command: string }) => x.command === 'jjGraphStudio.history.file'));
  assert.ok(
    menus['scm/resourceState/context'].some((x: { command: string }) => x.command === 'jjGraphStudio.history.file'),
  );
  assert.ok(
    menus['webview/context'].some((x: { command: string }) => x.command === 'jjGraphStudio.mini.evolutionSplit'),
  );
});
