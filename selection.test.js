const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {selectedText,runTool}=require('./selection');

test('select a subset of lines in an added file',()=>{
 const after='one\ntwo\nthree\n';
 const patch='@@ -0,0 +1,3 @@\n+one\n+two\n+three\n';
 assert.equal(selectedText('',after,patch,[{start:1,end:2}]).text,'two\n');
 assert.equal(selectedText('',after,patch,[{start:0,end:3}]).text,after);
 assert.throws(()=>selectedText('',after,patch,[{start:4,end:5}]),/Select at least/);
});

test('selection tool accepts a missing original only for an added file',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'jj-selection-test-'));
 t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const left=path.join(root,'left'),right=path.join(root,'right');
 const p='nested/tags.py',planFile=path.join(root,'plan.json');
 await fs.mkdir(left);await fs.mkdir(path.join(right,'nested'),{recursive:true});
 const after='one\ntwo\nthree\n',selected='two\n';
 await fs.writeFile(path.join(right,p),after);
 const plan={path:p,added:true,before:'',after:Buffer.from(after).toString('base64'),selected:Buffer.from(selected).toString('base64')};
 await fs.writeFile(planFile,JSON.stringify(plan));
 await runTool(planFile,left,right);
 assert.equal(await fs.readFile(path.join(right,p),'utf8'),selected);
 assert.equal(await fs.readFile(planFile+'.applied','utf8'),'ok');
 await fs.writeFile(path.join(right,p),after);
 await fs.mkdir(path.join(left,'nested'));await fs.writeFile(path.join(left,p),'');
 await assert.rejects(runTool(planFile,left,right),/original exists/);
 assert.equal(await fs.readFile(path.join(right,p),'utf8'),after);
 await fs.unlink(path.join(left,p));
 await fs.writeFile(planFile,JSON.stringify({...plan,added:false}));
 await assert.rejects(runTool(planFile,left,right),{code:'ENOENT'});
 assert.equal(await fs.readFile(path.join(right,p),'utf8'),after);
});
