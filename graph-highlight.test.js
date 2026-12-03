const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {graphHighlightCss}=require('./graph');
const read=name=>fs.readFileSync(path.join(__dirname,name),'utf8');
test('both graphs share warm selection fills',()=>{
 assert.match(graphHighlightCss,/--jj-graph-highlight:rgba\(224,195,106,\.24\)/);
 assert.match(graphHighlightCss,/--jj-graph-highlight-active:rgba\(224,195,106,\.40\)/);
 assert.ok(read('miniGraph.js').includes("'+graphHighlightCss+'"));
 assert.ok(read('extension.js').includes('${graphHighlightCss}'));
});
test('file history matches use full-row fills with a distinct active row',()=>{
 const s=read('miniGraph.js');
 assert.match(s,/\.row\.history-hit,\.row\.history-hit:hover,\.row\.source,\.row\.source:hover\{background:var\(--jj-graph-highlight\)/);
 assert.match(s,/\.row\.history-hit\.selected,\.row\.history-hit\.selected:hover\{background:var\(--jj-graph-highlight-active\)/);
 assert.ok(!s.includes("if(r.historyHit)layer.append(svg('circle'"));
});
test('operation source rows are borderless in both graphs',()=>{
 for(const name of ['miniGraph.js','extension.js']){
 const s=read(name);
 assert.ok(!s.includes('outline:1px solid #d29922'));
 assert.ok(!s.includes('rgba(211,153,34,.16)'));
 }
});

test('light themes have their own subdued gold fills',()=>{
 assert.match(graphHighlightCss,/body\.vscode-light,body\.vscode-high-contrast-light/);
});
