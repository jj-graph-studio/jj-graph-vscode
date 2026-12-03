const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {graphHighlightCss,fileHistoryCss}=require('./graph');
const read=name=>fs.readFileSync(path.join(__dirname,name),'utf8');
test('both graphs share the soft gold palette',()=>{
 assert.match(graphHighlightCss,/--jj-graph-highlight:rgba\(214,168,50,\.12\)/);
 assert.match(graphHighlightCss,/--jj-graph-highlight-active:rgba\(214,168,50,\.25\)/);
 assert.match(graphHighlightCss,/--jj-graph-highlight-label:#d6a832/);
 assert.ok(read('miniGraph.js').includes("'+graphHighlightCss+fileHistoryCss+'"));
 assert.ok(read('extension.js').includes('$'+'{graphHighlightCss}'));
 assert.match(fileHistoryCss,/--jj-file-history-fill:var\(--jj-graph-highlight\)/);
 assert.match(fileHistoryCss,/--jj-file-history-active:var\(--jj-graph-highlight-active\)/);
});
test('file history has full-row fill and left accent, no node ring',()=>{
 const s=read('miniGraph.js');
 assert.match(s,/\.row\.history-hit,\.row\.history-hit:hover\{background:var\(--jj-file-history-fill\)/);
 assert.match(s,/\.row\.history-hit\.selected,\.row\.history-hit\.selected:hover\{background:var\(--jj-file-history-active\)/);
 assert.ok(!s.includes("if(r.historyHit)layer.append(svg('circle'"));
 assert.match(s,/\.row\.history-hit::before,\.row\.source:not\(\.abandon\)::before\{[^}]*background:var\(--jj-graph-highlight-label\)/);
});
test('operation sources share borderless gold fill and left accent in both graphs',()=>{
 const mini=read('miniGraph.js'),big=read('extension.js');
 assert.match(mini,/\.row\.source,\.row\.source:hover\{background:var\(--jj-graph-highlight\)/);
 assert.match(big,/tbody\.drag-active tr\.drag-source,.*?\{background:var\(--jj-graph-highlight\)/);
 assert.match(big,/tbody\.drag-active tr\.drag-source td:first-child::before,tbody\.squash-mode tr\.squash-source td:first-child::before\{[^}]*background:var\(--jj-graph-highlight-label\)/);
 for(const s of [mini,big]){
 assert.ok(!s.includes('outline:1px solid #d29922'));
 assert.ok(!s.includes('rgba(211,153,34,.16)'));
 }
});
test('light themes have their own subdued gold fills',()=>{
 assert.match(graphHighlightCss,/body\.vscode-light,body\.vscode-high-contrast-light/);
 assert.match(graphHighlightCss,/--jj-graph-highlight-label:#996900/);
});
