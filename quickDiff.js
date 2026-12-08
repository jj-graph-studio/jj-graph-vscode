// Native VS Code Quick Diff. This separate, stable URI is intentionally
// dynamic, unlike the immutable revision URIs used by historical diffs.
const path=require('node:path');
const scheme='jj-graph-quick-diff';
const valid=id=>typeof id==='string'&&/^[a-f0-9]{40,64}$/.test(id);
function baselinePlan(parent,p,entries){
 if(!valid(parent))return null;
 const entry=entries.find(e=>(e.after||e.before)===p);
 if(entry?.conflict||entry?.conflictUnknown||entry?.status==='D')return null;
 if(entry?.status==='A'||entry?.status==='C')return {parent,p,empty:true};
 if(entry)return {parent,p:entry.before||p,empty:false};
 return {parent,p,empty:false,check:true};
}
function baselineKey(snapshot,entries){
 return JSON.stringify([snapshot?.parents||[],entries.map(e=>[e.status,e.before,e.after,!!e.conflict,!!e.conflictUnknown])]);
}
function createQuickDiff(vscode,context,{jj,safePath}){
 const models=new Map(),changed=new vscode.EventEmitter();
 function relative(root,uri){
  if(!['file','vscode-remote'].includes(uri.scheme))return null;
  const p=path.relative(root,uri.fsPath).split(path.sep).join('/');
  try{safePath(root,p);return p;}catch{return null;}
 }
 function target(m,uri){
  if(m.folderUri.scheme!==uri.scheme||m.folderUri.authority!==uri.authority)return null;
  const p=relative(m.root,uri);
  if(!p)return null;
  // Nested workspace roots must not be handled by the outer repository.
  for(const other of models.values())if(other!==m&&other.root.length>m.root.length&&relative(other.root,uri))return null;
  return p;
 }
 function enabled(){return vscode.workspace.isTrusted&&vscode.workspace.getConfiguration('jjGraphStudio').get('editorChangeDecorations',true);}
 async function plan(m,p){
  if(!enabled()||!m.snapshot||m.snapshot.parents?.length!==1)return null;
  const base=baselinePlan(m.snapshot.parents[0],p,m.entries);
  if(!base)return null;
  if(base.check){
   const k=base.parent+'\0'+p;
   if(!m.exists.has(k)){
    const task=jj(m.root,['--ignore-working-copy','file','list','-r',base.parent,'-T','path ++ "\\x1e"','--','file:'+JSON.stringify(p)]).then(raw=>raw.split('\x1e').includes(p));
    m.exists.set(k,task);
    task.catch(()=>{if(m.exists.get(k)===task)m.exists.delete(k);});
    while(m.exists.size>512)m.exists.delete(m.exists.keys().next().value);
   }
   if(!await m.exists.get(k))return null;
  }
  return base;
 }
 function invalidate(m){for(const uri of m.uris.values())changed.fire(uri);}
 function attach(root,folderUri,scm){
  const m={root,folderUri,scm,snapshot:null,entries:[],key:null,exists:new Map(),uris:new Map()};
  models.set(root,m);
  scm.quickDiffProvider={provideOriginalResource:async uri=>{
   if(!enabled())return undefined;
   const p=target(m,uri);
   if(!p)return undefined;
   try{
    const key=m.key;
    const base=await plan(m,p);
    if(!base||key!==m.key||models.get(root)!==m)return undefined;
    const original=uri.with({scheme,query:JSON.stringify({root,p}),fragment:''});
    m.uris.set(p,original);
    return original;
   }catch{return undefined;}
  }};
  return m;
 }
 function update(m,snapshot,entries){
  const key=baselineKey(snapshot,entries);
  if(key===m.key)return;
  const before=m.snapshot?.parents?.join(' '),after=snapshot?.parents?.join(' ');
  m.snapshot=snapshot;m.entries=entries;m.key=key;
  if(before!==after)m.exists.clear();
  invalidate(m);
 }
 function remove(m){models.delete(m.root);m.snapshot=null;m.entries=[];m.exists.clear();invalidate(m);m.uris.clear();}
 async function provideTextDocumentContent(uri){
  const {root,p}=JSON.parse(uri.query),m=models.get(root);
  // A stable original document can outlive a repository or a valid baseline.
  // Neutralize it instead of displaying a misleading whole-file addition.
  const neutral=()=>vscode.workspace.textDocuments.find(d=>['file','vscode-remote'].includes(d.uri.scheme)&&d.uri.fsPath===uri.fsPath&&(!m||d.uri.authority===m.folderUri.authority))?.getText()??'';
  if(!m||!enabled())return neutral();
  safePath(root,p);
  if(m.uris.get(p)?.toString()!==uri.toString())throw Error('Invalid quick diff resource.');
  const key=m.key,base=await plan(m,p);
  if(!base)return neutral();
  safePath(root,base.p);
  const content=base.empty?'':await jj(root,['--ignore-working-copy','file','show','-r',base.parent,'--','file:'+JSON.stringify(base.p)]);
  if(key!==m.key||models.get(root)!==m)return neutral();
  return content;
 }
 context.subscriptions.push(changed,vscode.workspace.registerTextDocumentContentProvider(scheme,{onDidChange:changed.event,provideTextDocumentContent}),
 vscode.workspace.onDidChangeConfiguration(e=>{if(e.affectsConfiguration('jjGraphStudio.editorChangeDecorations'))for(const m of models.values()){
  // Re-register so the workbench re-queries original resources, including
  // files for which the provider previously returned undefined.
  const provider=m.scm.quickDiffProvider;m.scm.quickDiffProvider=undefined;m.scm.quickDiffProvider=provider;invalidate(m);
 }}));
 return {attach,update,remove};
}
module.exports={baselinePlan,baselineKey,createQuickDiff};
