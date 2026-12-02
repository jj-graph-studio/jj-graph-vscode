const {test}=require('node:test');
const assert=require('node:assert/strict');
const Module=require('node:module');
const original=Module._load;
let scm;
try{
 Module._load=function(name,...args){if(name==='vscode')return {};return original.call(this,name,...args);};
 scm=require('./scm');
}finally{Module._load=original;}
const pkg=require('./package.json');
test('tracking menus: only Untrack in Changes, both actions in Explorer',()=>{
 const menus=pkg.contributes.menus;
 const filter=items=>items.filter(x=>/\.(untrack|track)$/.test(x.command));
 assert.deepEqual(filter(menus['scm/resourceState/context']).map(x=>x.command),['jjGraphStudio.scm.untrack']);
 assert.match(filter(menus['scm/resourceState/context'])[0].when,/scmResourceGroup == changes/);
 assert.deepEqual(filter(menus['explorer/context']).map(x=>x.command),['jjGraphStudio.scm.track','jjGraphStudio.scm.untrack']);
});
test('tracking uses exact file selectors and refuses repository metadata',()=>{
 assert.deepEqual(scm.trackingArgs('track','a [b]*.txt'),['file','track','--','file:"a [b]*.txt"']);
 assert.deepEqual(scm.trackingArgs('untrack','-x'),['file','untrack','--','file:"-x"']);
 assert.throws(()=>scm.trackingArgs('untrack','.jj/repo/store'));
});
function fixture(initial,{fail=false,ignored=false,confirm=false}={}){
 let state=initial;const calls=[];
 return {calls,tracked:async()=>state,verify:async()=>calls.push('verify'),confirmIgnored:async()=>{calls.push('confirm');return confirm;},
 write:async args=>{calls.push(args);if(fail)throw Error('not ignored');if(!ignored||args.includes('--include-ignored'))state=args[1]==='track';return ''; }};
}
test('untrack calls native JJ without editing ignore rules',async()=>{
 const f=fixture(true);
 assert.deepEqual(await scm.changeTracking('untrack','a',f),{changed:true});
 assert.deepEqual(f.calls,['verify',['file','untrack','--','file:"a"']]);
});
test('native refusal is explained and no alternative write is attempted',async()=>{
 const f=fixture(true,{fail:true});
 await assert.rejects(scm.changeTracking('untrack','a',f),/No ignore rules were changed/);
 assert.equal(f.calls.length,2);
});
test('ignored tracking requires explicit confirmation',async()=>{
 const f=fixture(false,{ignored:true});
 assert.deepEqual(await scm.changeTracking('track','a',f),{changed:false});
 assert.equal(f.calls.length,3);
 const g=fixture(false,{ignored:true,confirm:true});
 assert.deepEqual(await scm.changeTracking('track','a',g),{changed:true});
 assert.deepEqual(g.calls.at(-1),['file','track','--include-ignored','--','file:"a"']);
});
test('already tracked file is a no-op',async()=>{
 const f=fixture(true);
 assert.deepEqual(await scm.changeTracking('track','a',f),{changed:false,already:true});
 assert.deepEqual(f.calls,['verify']);
});
