import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileHistoryCss, graphHighlightCss } from '../src/shared/graph';

const rootDir = path.resolve(__dirname, '../..');
const read = (rel: string) => fs.readFileSync(path.join(rootDir, rel), 'utf8');

test('both graphs share the soft gold palette via shared stylesheet', () => {
  const shared = read('media/shared.css');
  assert.match(shared, /--jj-graph-highlight:\s*rgba\(214,\s*168,\s*50,\s*0\.12\)/);
  assert.match(shared, /--jj-graph-highlight-active:\s*rgba\(214,\s*168,\s*50,\s*0\.25\)/);
  assert.match(shared, /--jj-graph-highlight-label:\s*#d6a832/);
  assert.match(shared, /--jj-file-history-fill:\s*var\(--jj-graph-highlight\)/);
  assert.match(shared, /--jj-file-history-active:\s*var\(--jj-graph-highlight-active\)/);
  assert.ok(read('src/bigGraph.ts').includes("media('shared.css')"));
  assert.ok(read('src/miniGraph.ts').includes("media('shared.css')"));
  assert.match(graphHighlightCss, /--jj-graph-highlight-label:#d6a832/);
  assert.match(fileHistoryCss, /--jj-file-history-fill:var\(--jj-graph-highlight\)/);
});

test('file history has full-row fill and left accent, no node ring', () => {
  const miniCss = read('media/miniGraph.css');
  const svgGraph = read('src/webview/svgGraph.ts');
  assert.match(miniCss, /\.row\.history-hit,\s*\.row\.history-hit:hover\s*\{\s*background:\s*var\(--jj-file-history-fill\)/);
  assert.match(
    miniCss,
    /\.row\.history-hit\.selected,\s*\.row\.history-hit\.selected:hover\s*\{\s*background:\s*var\(--jj-file-history-active\)/,
  );
  assert.ok(!svgGraph.includes('historyHit'));
  assert.match(
    miniCss,
    /\.row\.history-hit::before,\s*\.row\.source:not\(\.abandon\)::before\s*\{[^}]*background:\s*var\(--jj-graph-highlight-label\)/,
  );
});

test('operation sources share borderless gold fill and left accent in both graphs', () => {
  const miniCss = read('media/miniGraph.css');
  const bigCss = read('media/bigGraph.css');
  assert.match(miniCss, /\.row\.source,\s*\.row\.source:hover\s*\{\s*background:\s*var\(--jj-graph-highlight\)/);
  assert.match(bigCss, /tbody\.drag-active tr\.drag-source,[\s\S]*?background:\s*var\(--jj-graph-highlight\)/);
  assert.match(
    bigCss,
    /tbody\.drag-active tr\.drag-source td:first-child::before,\s*tbody\.squash-mode tr\.squash-source td:first-child::before\s*\{[^}]*background:\s*var\(--jj-graph-highlight-label\)/,
  );
  for (const s of [miniCss, bigCss]) {
    assert.ok(!s.includes('outline:1px solid #d29922'));
    assert.ok(!s.includes('rgba(211,153,34,.16)'));
  }
});

test('light themes have their own subdued gold fills', () => {
  const shared = read('media/shared.css');
  assert.match(shared, /body\.vscode-light,\s*body\.vscode-high-contrast-light/);
  assert.match(shared, /--jj-graph-highlight-label:\s*#996900/);
});
