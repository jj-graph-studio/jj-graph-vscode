import assert from 'node:assert/strict';
import test from 'node:test';
import {
  connectedDag,
  graphPaths,
  lanes,
  PALETTE,
  PALETTE_TEXT,
  paletteColor,
  paletteTextColor,
  visibleDescendants,
} from '../src/shared/graph';

function bezierPoint(
  x1: number,
  y1: number,
  cx1: number,
  cy1: number,
  cx2: number,
  cy2: number,
  x2: number,
  y2: number,
  t: number,
): [number, number] {
  const u = 1 - t;
  return [
    u * u * u * x1 + 3 * u * u * t * cx1 + 3 * u * t * t * cx2 + t * t * t * x2,
    u * u * u * y1 + 3 * u * u * t * cy1 + 3 * u * t * t * cy2 + t * t * t * y2,
  ];
}

function parseSingleCubic(d: string): [number, number, number, number, number, number, number, number] {
  const m = /^M([\d.]+) ([\d.]+) C([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+)$/.exec(d);
  assert.ok(m, `Expected single cubic bezier path, got: ${d}`);
  return m.slice(1).map(Number) as [number, number, number, number, number, number, number, number];
}

test('linear history', () => {
  const r = lanes([
    { id: 'a', parents: ['b'] },
    { id: 'b', parents: ['c'] },
    { id: 'c', parents: [] },
  ]);
  assert.deepEqual(
    r.map((x) => x.lane),
    [0, 0, 0],
  );
  assert.equal(r[0].color, r[2].color);
});

test('merge', () => {
  const r = lanes([
    { id: 'm', parents: ['a', 'b'] },
    { id: 'a', parents: ['c'] },
    { id: 'b', parents: ['c'] },
    { id: 'c', parents: [] },
  ]);
  assert.equal(r[0].edges.filter((e) => e.part === 'bottom').length, 2);
  assert.equal(r[3].width, 1);
});

test('filtered parent', () => {
  const r = lanes([
    { id: 'a', parents: ['hidden'] },
    { id: 'b', parents: [] },
  ]);
  assert.equal(r[1].lane, 0);
  assert.equal(r[0].hiddenParents, 1);
});

test('only outgoing working-copy segments turn gray, including merge branches', () => {
  const rows = lanes([
    { id: 'tip', parents: ['wc', 'side'] },
    { id: 'wc', parents: ['base', 'merge', 'hidden'], current: true },
    { id: 'side', parents: ['root'] },
    { id: 'base', parents: ['root'] },
    { id: 'merge', parents: ['root'] },
    { id: 'root', parents: [] },
  ]);
  const paths = graphPaths(
    rows,
    (lane) => lane * 14 + 16,
    (row) => row * 22 + 11,
  );
  const gray = paths.filter((p) => p.workingCopy);
  assert.equal(gray.length, 2);
  assert.equal(rows[1].hiddenParents, 1);
  assert.ok(gray.every((p) => /^M16 33 [LC].+ 55$/.test(p.d)));
  assert.ok(gray.some((p) => p.curved));

  const branchPaths = paths.filter((p) => !p.workingCopy);
  assert.ok(branchPaths.some((p) => p.d === 'M16 11 L16 33'));
  assert.ok(branchPaths.some((p) => p.d.startsWith('M16 55 L16 77')));
  const passThrough = branchPaths.filter((p) => p.color === rows[2].color);
  assert.ok(passThrough.some((p) => /44 55/.test(p.d)));
});

test('working-copy styling stops at the next row center across expanded details', () => {
  const rows = lanes([
    { id: 'wc', parents: ['parent'], current: '@' },
    { id: 'parent', parents: ['root'] },
    { id: 'root', parents: [] },
  ]);
  const paths = graphPaths(
    rows,
    () => 16,
    (i) => [11, 153, 175][i],
  );
  assert.deepEqual(
    paths.map(({ d, workingCopy }) => [d, workingCopy]),
    [
      ['M16 11 L16 153', true],
      ['M16 153 L16 175', false],
    ],
  );
});

test('side branch retains its own color through straight and joining curve segments', () => {
  const rows = lanes([
    { id: 'main', parents: ['base'] },
    { id: 'side-tip', parents: ['side-middle'] },
    { id: 'side-middle', parents: ['base'] },
    { id: 'base', parents: ['root'] },
    { id: 'root', parents: [] },
  ]);
  const side = rows[2];
  const base = rows[3];
  assert.notEqual(side.color, base.color);
  assert.equal(side.color, rows[1].color);
  const join = side.edges.find((e) => e.part === 'bottom' && e.from === side.lane && e.to === base.lane);
  assert.equal(join?.color, side.color);
  const paths = graphPaths(
    rows,
    (i) => 16 + i * 14,
    (i) => 11 + i * 22,
  );
  const straight = paths.find((p) => p.color === side.color && !p.curved);
  const curve = paths.find((p) => p.color === side.color && p.curved);
  assert.equal(straight?.d, 'M30 33 L30 55');
  assert.match(curve?.d ?? '', /^M30 55 C.*16 77$/);
});

test('merge legs retain separate branch colors at both ends', () => {
  const rows = lanes([
    { id: 'merge', parents: ['main', 'side'] },
    { id: 'main', parents: ['base'] },
    { id: 'side', parents: ['base'] },
    { id: 'base', parents: [] },
  ]);
  const outgoing = rows[0].edges.filter((e) => e.part === 'bottom');
  assert.deepEqual(
    outgoing.map((e) => e.color),
    [rows[1].color, rows[2].color],
  );
  assert.notEqual(rows[1].color, rows[2].color);
  assert.equal(
    rows[2].edges.find((e) => e.part === 'bottom' && e.from === rows[2].lane)?.color,
    rows[2].color,
  );
});

test('expanded detail rows lengthen a vertical track before a leftward join', () => {
  const rows = [{ lane: 1, edges: [{ from: 1, to: 0, color: 1, part: 'bottom' as const }] }, { lane: 0, edges: [] }];
  const compact = graphPaths(rows, (i) => 16 + i * 14, (i) => [11, 33][i])[0];
  const expanded = graphPaths(rows, (i) => 16 + i * 14, (i) => [11, 253][i])[0];
  assert.match(compact.d, /^M30 11 C30 [\d.]+ 16 [\d.]+ 16 33$/);
  assert.match(expanded.d, /^M30 11 L30 231 C30 242 16 242 16 253$/);
  assert.equal(expanded.color, 1);
});

test('expanded detail rows preserve short rightward forks at their source', () => {
  const rows = [{ lane: 0, edges: [{ from: 0, to: 1, color: 1, part: 'bottom' as const }] }, { lane: 1, edges: [] }];
  const expanded = graphPaths(rows, (i) => 16 + i * 14, (i) => [11, 253][i])[0];
  assert.match(expanded.d, /^M16 11 C16 22 30 22 30 33 L30 253$/);
});

test('expanded details leave unrelated straight tracks vertical', () => {
  const rows = [
    {
      lane: 0,
      edges: [
        { from: 0, to: 0, color: 0, part: 'bottom' as const },
        { from: 1, to: 1, color: 1, part: 'bottom' as const },
      ],
    },
    { lane: 0, edges: [] },
  ];
  assert.deepEqual(
    graphPaths(rows, (i) => 16 + i * 14, (i) => [11, 253][i]).map((p) => p.d),
    ['M16 11 L16 253', 'M30 11 L30 253'],
  );
});

test('two consecutive side-by-side merges (4 lanes) separate straight segments from curved transitions', () => {
  const rows = lanes([
    { id: 'top', parents: ['m1', 'm2'] },
    { id: 'm1', parents: ['a1', 'b1'] },
    { id: 'm2', parents: ['a2', 'b2'] },
    { id: 'a1', parents: ['base'] },
    { id: 'b1', parents: ['base'] },
    { id: 'a2', parents: ['base'] },
    { id: 'b2', parents: ['base'] },
    { id: 'base', parents: [] },
  ]);
  assert.equal(Math.max(...rows.map((r) => r.width)), 4);
  const paths = graphPaths(rows, (i) => i * 14 + 16, (i) => i * 22 + 11);
  // Straight vertical segments must never be flagged as curved (which would give
  // them a 4px background casing that notches crossing curves).
  for (const p of paths) {
    if (p.curved) {
      assert.ok(p.d.includes(' C'), `Expected curved path to contain a curve: ${p.d}`);
    } else {
      assert.ok(!p.d.includes(' C'), `Expected straight path to contain no curve: ${p.d}`);
    }
  }
  // m2's vertical track (lane 2, x=44 from y=55 to y=99) must remain straight.
  assert.ok(paths.some((p) => !p.curved && p.d === 'M44 55 L44 77 L44 99'));
});

test('parallel multi-lane shifts maintain clearance above 4px casing width', () => {
  const rows = [
    {
      lane: 0,
      edges: [
        { from: 0, to: 2, color: 1, part: 'bottom' as const },
        { from: 1, to: 3, color: 2, part: 'bottom' as const },
      ],
    },
    { lane: 0, edges: [] },
  ];
  const paths = graphPaths(rows, (i) => i * 14 + 16, (i) => i * 22 + 11);
  assert.equal(paths.length, 2);
  const a = parseSingleCubic(paths[0].d);
  const b = parseSingleCubic(paths[1].d);
  let minDist = Infinity;
  for (let i = 0; i <= 100; i++) {
    const pA = bezierPoint(...a, i / 100);
    for (let j = 0; j <= 100; j++) {
      const pB = bezierPoint(...b, j / 100);
      minDist = Math.min(minDist, Math.hypot(pA[0] - pB[0], pA[1] - pB[1]));
    }
  }
  assert.ok(minDist > 4.5, `Expected parallel curves to stay >4.5px apart, got ${minDist.toFixed(2)}px`);
});

test('visibleDescendants finds all transitive descendants in linear time', () => {
  const rows = [
    { id: 'tip', parents: ['m1', 'm2'] },
    { id: 'm1', parents: ['a'] },
    { id: 'm2', parents: ['a', 'b'] },
    { id: 'a', parents: ['root'] },
    { id: 'b', parents: ['root'] },
    { id: 'root', parents: [] },
  ];
  assert.deepEqual([...visibleDescendants(rows, 'a')].sort(), ['a', 'm1', 'm2', 'tip']);
  assert.deepEqual([...visibleDescendants(rows, 'b')].sort(), ['b', 'm2', 'tip']);
  assert.equal(connectedDag(rows, ['tip', 'm1', 'm2', 'a']), true);
  assert.equal(connectedDag(rows, ['m1', 'a']), true);
  assert.equal(connectedDag(rows, ['tip', 'm1', 'a']), false); // m2 is an omitted intermediate commit
  assert.equal(connectedDag(rows, ['tip', 'a']), false);
});

test('palette has matching contrast foreground entries', () => {
  assert.equal(PALETTE.length, PALETTE_TEXT.length);
  for (let i = 0; i < PALETTE.length; i++) {
    assert.match(paletteColor(i), /^#[0-9a-f]{6}$/i);
    assert.match(paletteTextColor(i), /^#(ffffff|101010)$/);
  }
});
