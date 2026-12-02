const {test}=require('node:test');
const assert=require('node:assert/strict');
const Module=require('node:module');
const original=Module._load;let h;
try{Module._load=function(name,...args){if(name==='vscode')return {};return original.call(this,name,...args);};h=require('./history');}finally{Module._load=original;}
const a='a'.repeat(40),b='b'.repeat(40),c='c'.repeat(40);
test('parse evolution uses predecessor edges, not chronological adjacency',()=>{
 const rows=h.parseEvolution(a+'\x1f'+b+' '+c+'\x1f2026-12-03 01:00:00\x1fchange\x1fsquash\x1e'+b+'\x1f\x1f2026-12-02 10:00:00\x1fchange\x1fsnapshot\x1e');
 assert.deepEqual(rows[0].parents,[b,c]);assert.deepEqual(rows[1].parents,[]);
 assert.throws(()=>h.parseEvolution('bad\x1f\x1fdate\x1fchange\x1fop\x1e'));
});
test('file history uses literal exact path and no graph',async()=>{
 let args;
 const found=await h.fileHistoryIds(async a0=>{args=a0;return a+'\n'+b+'\n';},'a [b]*.txt');
 assert.deepEqual(found,[a,b]);assert.equal(args.at(-1),'file:"a [b]*.txt"');assert.ok(args.includes('--no-graph'));
});
test('split rejects changed parents before any mutation',async()=>{
 const jj=async args=>{assert.ok(args.includes('log'));const id=args[args.indexOf('-r')+1];return id+'\x1fchange\x1f'+(id===a?b:c)+'\x1f0';};
 await assert.rejects(h.checkSplit(jj,a,b),/identical single parents/);
});
test('history commands are present in expected menus',()=>{
 const menus=require('./package.json').contributes.menus;
 assert.ok(menus['explorer/context'].some(x=>x.command==='jjGraphStudio.history.file'));
 assert.ok(menus['scm/resourceState/context'].some(x=>x.command==='jjGraphStudio.history.file'));
 assert.ok(menus['webview/context'].some(x=>x.command==='jjGraphStudio.mini.evolutionSplit'));
});
