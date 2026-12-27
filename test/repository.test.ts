import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRefreshQueue, createRepositoryManager, hasJjDirectory } from '../src/repository';

test('repository discovery shares concurrent work and expires cached roots', async () => {
  let now = 0;
  let calls = 0;
  const cwd = path.resolve('mock-repo');
  const manager = createRepositoryManager({
    now: () => now,
    discover: async () => {
      calls++;
      return cwd;
    },
  });
  await Promise.all([manager.root(cwd), manager.root(cwd), manager.root(cwd)]);
  assert.equal(calls, 1);
  for (let i = 1; i < 10; i++) {
    now = i * 3000;
    await manager.root(cwd);
  }
  assert.equal(calls, 1);
  now = 30000;
  await manager.root(cwd);
  assert.equal(calls, 2);
  manager.invalidate(cwd);
  await manager.root(cwd);
  assert.equal(calls, 3);
});

test('failed repository discovery is not cached', async () => {
  let calls = 0;
  const cwd = path.resolve('mock-repo');
  const manager = createRepositoryManager({
    discover: async () => {
      if (++calls === 1) throw Error('missing');
      return cwd;
    },
  });
  await assert.rejects(manager.root(cwd), /missing/);
  assert.equal(await manager.root(cwd), cwd);
  assert.equal(calls, 2);
});

test('writes are exclusive for one root, not for unrelated repositories', async () => {
  const a = path.resolve('repo-a');
  const b = path.resolve('repo-b');
  const manager = createRepositoryManager({ discover: async (cwd) => (cwd === b ? b : a) });
  const release = await manager.acquire(a);
  try {
    assert.equal(manager.isWriting(a), true);
    assert.equal(manager.isWriting(b), false);
    await assert.rejects(manager.acquire(path.join(a, 'nested')), /Another JJ operation/);
    const other = await manager.acquire(b);
    other();
  } finally {
    release();
  }
  assert.equal(manager.isWriting(a), false);
  await assert.rejects(
    manager.withWrite(a, async () => {
      throw Error('cancelled');
    }),
    /cancelled/,
  );
  const next = await manager.acquire(a);
  next();
});

test('overlapping refreshes coalesce and stale results are discarded', async () => {
  let start!: () => void;
  let unblock!: () => void;
  let calls = 0;
  const seen: number[] = [];
  const ready = new Promise<void>((r) => (start = r));
  const blocked = new Promise<void>((r) => (unblock = r));
  const refresh = createRefreshQueue(async (current) => {
    const n = ++calls;
    if (n === 1) {
      start();
      await blocked;
    }
    if (current()) seen.push(n);
  });
  const first = refresh();
  await ready;
  const second = refresh();
  const third = refresh();
  unblock();
  await Promise.all([first, second, third]);
  assert.equal(calls, 2);
  assert.deepEqual(seen, [2]);
  await refresh();
  assert.deepEqual(seen, [2, 3]);
});

test('hasJjDirectory detects nested JJ repos without spawning processes', async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'jj-detect-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const nested = path.join(tmp, 'a', 'b');
  await fs.mkdir(nested, { recursive: true });
  assert.equal(await hasJjDirectory(nested), false);
  await fs.mkdir(path.join(tmp, '.jj'));
  assert.equal(await hasJjDirectory(nested), true);
});
