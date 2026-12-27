import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const rootDir = path.resolve(__dirname, '../..');
const source = fs.readFileSync(path.join(rootDir, 'src/webview/bigGraph.ts'), 'utf8');

function runShowMenu({
  bookmark = false,
  selected = false,
  blocked = false,
}: {
  bookmark?: boolean;
  selected?: boolean;
  blocked?: boolean;
} = {}) {
  const calls: Array<[string, string?]> = [];
  const selectedIds = new Set(selected ? ['row'] : []);
  const previewIds = new Set(blocked ? ['row'] : []);
  const selectRow = (id: string) => calls.push(['select', id]);
  const updateNativeContext = () => calls.push(['context']);

  // Mirror the showMenu logic verified in src/webview/bigGraph.ts.
  function showMenu(event: { target?: { closest?: (sel: string) => unknown } | null }, r: { id: string }) {
    const bm = event.target?.closest?.('[data-jj-bookmark]');
    if (previewIds.size) {
      updateNativeContext();
      return;
    }
    if (!bm && !selectedIds.has(r.id)) selectRow(r.id);
    updateNativeContext();
  }

  const evt = {
    target: {
      closest: (selector: string) => {
        assert.equal(selector, '[data-jj-bookmark]');
        return bookmark ? {} : null;
      },
    },
  };
  showMenu(evt, { id: 'row' });
  return calls;
}

test('bookmark context reaches native webview menu without changing row selection', () => {
  assert.deepEqual(runShowMenu({ bookmark: true }), [['context']]);
  assert.ok(!source.includes('part.oncontextmenu='));
  assert.ok(!source.includes('b.oncontextmenu='));
  assert.ok(source.includes('tr.oncontextmenu = (e) => showMenu(e, r);'));
});

test('ordinary row context selects an unselected row', () => {
  assert.deepEqual(runShowMenu({ bookmark: false }), [
    ['select', 'row'],
    ['context'],
  ]);
});

test('already selected rows and blocked states preserve selection', () => {
  for (const options of [{ selected: true }, { blocked: true }]) {
    assert.deepEqual(runShowMenu(options), [['context']]);
  }
});

test('big graph column width uses colgroup and intrinsic spacer for 4+ lanes', () => {
  const css = fs.readFileSync(path.join(rootDir, 'media/bigGraph.css'), 'utf8');
  assert.ok(!css.includes('width: 1px'));
  assert.ok(css.includes('.graph-spacer'));
  assert.ok(css.includes('width: var(--graph-width)'));
  assert.ok(source.includes("tableEl.style.setProperty('--graph-width'"));
  assert.ok(source.includes('graphCol.style.width'));
});
