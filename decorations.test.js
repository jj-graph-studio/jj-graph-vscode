const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {decorationSpec,changedKeys}=require('./decorations');
test('JJ status badges use native theme colors on real files and propagate to folders',()=>{
 for(const [status,color] of [['A','added'],['M','modified'],['D','deleted'],['R','renamed'],['C','added']]){
  const spec=decorationSpec({status},true);
  assert.equal(spec.badge,status);assert.equal(spec.color,'gitDecoration.'+color+'ResourceForeground');assert.equal(spec.propagate,true);
  assert.equal(decorationSpec({status}).propagate,false);
 }
 assert.equal(decorationSpec(undefined,true),undefined);
});
test('conflict badges take precedence over ordinary file changes',()=>{
 const spec=decorationSpec({status:'M',conflict:true},true);
 assert.equal(spec.badge,'!');assert.equal(spec.color,'gitDecoration.conflictingResourceForeground');
 assert.equal(decorationSpec({status:'A',conflictUnknown:true},true).badge,'?');
});
test('changed decoration keys invalidate old and new paths including clean files',()=>{
 const before=new Map([['old',{status:'M'}],['stable',{status:'A'}],['conflict',{status:'M',conflict:true}]]);
 const after=new Map([['new',{status:'R'}],['stable',{status:'A'}],['conflict',{status:'M',conflict:false}]]);
 assert.deepEqual(changedKeys(before,after),['old','conflict','new']);
 assert.deepEqual(changedKeys(after,new Map()),['new','stable','conflict']);
});
test('SCM shares the existing refresh data with Explorer decorations and clears invalid state',()=>{
 const scm=fs.readFileSync(path.join(__dirname,'scm.js'),'utf8');
 assert.ok(scm.includes('explorer?m.explorerEntries:m.entries'));
 assert.ok(scm.includes('nextExplorer.set(explorerUri.toString(),entry)'));
 assert.ok(scm.includes('changedKeys(m.explorerEntries,nextExplorer)'));
 assert.ok(scm.includes('clearExplorer(m);repository.invalidate'));
 assert.ok(scm.includes('m.explorerEntries.clear();quickDiff.remove(m.quickDiff);m.scm.dispose()'));
 const pkg=JSON.parse(fs.readFileSync(path.join(__dirname,'package.json'),'utf8'));
 const groups=[pkg.contributes.configuration].flat();
 assert.ok(groups.some(g=>g.properties?.['jjGraphStudio.explorerDecorations']?.default===true));
});
