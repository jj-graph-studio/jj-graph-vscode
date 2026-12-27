import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createRevisionContentCache,
  createSemaphore,
  formatDiffBuffer,
  isBinaryBuffer,
  MAX_TEXT_PREVIEW_BYTES,
  parseBatchBlobs,
  parseBatchCheck,
} from '../src/diffContent';

test('binary buffers produce lightweight placeholders instead of garbled UTF-8', () => {
  const stl = Buffer.from([0x73, 0x6f, 0x6c, 0x69, 0x64, 0x00, 0xff, 0xfe, 0x01]);
  assert.equal(isBinaryBuffer(stl), true);
  assert.match(formatDiffBuffer(stl), /^Binary file \(9 B, sha256: [0-9a-f]{12}\) — content not shown in text diff\.\n$/);

  const text = Buffer.from('hello 世界\n', 'utf8');
  assert.equal(isBinaryBuffer(text), false);
  assert.equal(formatDiffBuffer(text), 'hello 世界\n');
});

test('oversized text buffers produce a size placeholder', () => {
  const big = Buffer.alloc(MAX_TEXT_PREVIEW_BYTES + 1, 0x61);
  assert.equal(isBinaryBuffer(big), false);
  assert.match(formatDiffBuffer(big), /^Large file \(2\.00 MB\) — content omitted from diff preview\.\n$/);
});

test('parseBatchCheck and parseBatchBlobs handle binary blobs, UTF-8 paths, and missing entries', () => {
  const items = [
    { key: 'k1', spec: 'abc:output/20260428_向前走/state4_data.mat' },
    { key: 'k2', spec: 'abc:README.md' },
    { key: 'k3', spec: 'abc:deleted.txt' },
  ];
  const checkOut = [
    `${'1'.repeat(40)} blob 5`,
    `${'2'.repeat(40)} blob 11`,
    'abc:deleted.txt missing',
  ].join('\n') + '\n';

  const checked = parseBatchCheck(checkOut, items);
  assert.equal(checked[0].missing, false);
  assert.equal(checked[0].size, 5);
  assert.equal(checked[1].size, 11);
  assert.equal(checked[2].missing, true);

  const b1 = Buffer.from([0x00, 0x01, 0x0a, 0x02, 0x03]); // contains both NUL and LF
  const b2 = Buffer.from('hello world', 'utf8');
  const batchOut = Buffer.concat([
    Buffer.from(`${'1'.repeat(40)} blob ${b1.length}\n`),
    b1,
    Buffer.from('\n'),
    Buffer.from(`${'2'.repeat(40)} blob ${b2.length}\n`),
    b2,
    Buffer.from('\n'),
  ]);

  const blobs = parseBatchBlobs(batchOut, [
    { key: 'k1', oid: '1'.repeat(40), size: b1.length },
    { key: 'k2', oid: '2'.repeat(40), size: b2.length },
  ]);
  assert.deepEqual(blobs.get('k1'), b1);
  assert.deepEqual(blobs.get('k2'), b2);
});

test('semaphore bounds concurrent executions', async () => {
  const limit = createSemaphore(2);
  let active = 0;
  let peak = 0;
  await Promise.all(
    Array.from({ length: 8 }, () =>
      limit(async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 10));
        active--;
      }),
    ),
  );
  assert.equal(peak, 2);
});

test('revision content cache evicts oldest entries by count and byte budget', () => {
  const cache = createRevisionContentCache(2, 100);
  cache.set('a', '1111');
  cache.set('b', '2222');
  assert.equal(cache.get('a'), '1111'); // refreshes 'a'
  cache.set('c', '3333'); // evicts 'b'
  assert.equal(cache.has('b'), false);
  assert.equal(cache.get('a'), '1111');
  assert.equal(cache.get('c'), '3333');
});
