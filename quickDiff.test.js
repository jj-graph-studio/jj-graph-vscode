const {test}=require('node:test');
const assert=require('node:assert/strict');
const {baselinePlan,baselineKey,createQuickDiff}=require('./quickDiff');
const parent='a'.repeat(40),next='b'.repeat(40);
test('quick diff plans modified, added, renamed, copied and clean paths',()=>{
 const entries=[{status:'M',before:'m',after:'m'},{status:'A',after:'a'},{status:'R',before:'old',after:'new'},{status:'C',before:'m',after:'copy'}];
 assert.deepEqual(baselinePlan(parent,'m',entries),{parent,p:'m',empty:false});
 assert.deepEqual(baselinePlan(parent,'a',entries),{parent,p:'a',empty:true});
 assert.deepEqual(baselinePlan(parent,'new',entries),{parent,p:'old',empty:false});
 assert.deepEqual(baselinePlan(parent,'copy',entries),{parent,p:'copy',empty:true});
 assert.deepEqual(baselinePlan(parent,'clean',entries),{parent,p:'clean',empty:false,check:true});
});
test('unknown or conflicting base is never used as a normal diff',()=>{
 assert.equal(baselinePlan('', 'f', []),null);
 for(const e of [{status:'M',conflict:true},{status:'M',conflictUnknown:true},{status:'D'}])assert.equal(baselinePlan(parent,'f',[{before:'f',...e}]),null);
});
test('base invalidation tracks parents even when status list is unchanged',()=>{
 const e=[{status:'M',before:'f',after:'f'}];
 assert.notEqual(baselineKey({parents:[parent]},e),baselineKey({parents:[next]},e));
 assert.equal(baselineKey({id:'a',parents:[parent]},e),baselineKey({id:'b',parents:[parent]},e));
 assert.notEqual(baselineKey({parents:[parent]},e),baselineKey({parents:[parent]},[]));
});
test('stable quick diff URI updates after parent changes and excludes ignored files',async()=>{
 const path=require('node:path'),root=path.resolve('quick-diff-test');
 const makeUri=(fsPath,scheme='file',query='',authority='')=>({fsPath,scheme,query,authority,with(o){return makeUri(fsPath,o.scheme??scheme,o.query??query,o.authority??authority);},toString(){return scheme+':'+authority+':'+fsPath+'?'+query;}});
 const events=[],calls=[];let provider;
 const vscode={EventEmitter:class{constructor(){this.event=()=>{};}fire(u){events.push(u.toString());}},workspace:{isTrusted:true,textDocuments:[],getConfiguration:()=>({get:()=>true}),registerTextDocumentContentProvider:(_,p)=>{provider=p;return {};},onDidChangeConfiguration:()=>({})}};
 const q=createQuickDiff(vscode,{subscriptions:[]},{safePath:(r,p)=>{if(!p||p==='..'||p.startsWith('../'))throw Error('outside');return path.join(r,p);},jj:async(r,args)=>{calls.push(args);if(args.includes('list'))return args.at(-1)==='file:"clean"'?'clean\x1e':'';return args[args.indexOf('-r')+1];}});
 const scm={},m=q.attach(root,makeUri(root),scm);
 q.update(m,{parents:[parent]},[{status:'M',before:'f',after:'f'}]);
 const uri=makeUri(path.join(root,'f')),original=await scm.quickDiffProvider.provideOriginalResource(uri);
 assert.ok(original);assert.equal(await provider.provideTextDocumentContent(original),parent);
 assert.equal(await scm.quickDiffProvider.provideOriginalResource(makeUri(path.join(root,'ignored'))),undefined);
 const clean=makeUri(path.join(root,'clean'));
 assert.ok(await scm.quickDiffProvider.provideOriginalResource(clean));
 assert.ok(await scm.quickDiffProvider.provideOriginalResource(clean));
 assert.equal(calls.filter(a=>a.includes('list')&&a.at(-1)==='file:"clean"').length,1);
 q.update(m,{parents:[next]},[{status:'M',before:'f',after:'f'}]);
 assert.ok(events.includes(original.toString()));
 assert.equal((await scm.quickDiffProvider.provideOriginalResource(uri)).toString(),original.toString());
 assert.equal(await provider.provideTextDocumentContent(original),next);
 q.update(m,{parents:[parent,next]},[]);
 assert.equal(await scm.quickDiffProvider.provideOriginalResource(uri),undefined);
});
