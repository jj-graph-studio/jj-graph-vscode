const vscode=require('vscode');
const path=require('node:path');
const fs=require('node:fs/promises');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const exec=promisify(execFile);
const scheme='jj-graph-revision';
const workingBaseScheme='jj-graph-working-base';
const isRevisionScheme=value=>value===scheme||value===workingBaseScheme;
// Only tabs opened by our own working-copy Multi Diff may use this fallback.
// Weak keys let closed tabs be garbage-collected.
const workingTabs=new WeakMap();
const pendingWorkingTabs=new Map();
function matchesWorkingTitle(label,title){
 // The label is ours; the surrounding file-count decoration belongs to
 // VS Code and can vary with locale and version.
 return typeof label==='string'&&(label===title||label.startsWith(title+' ')||label.startsWith(title+'(')||label.startsWith(title+'（'));
}
function groupKey(group){return group?.viewColumn??group;}
function samePair(a,b){return a.original?.toString()===b.original?.toString()&&a.modified?.toString()===b.modified?.toString();}
function workingDiffPairs(tab){
 if(!tab)return [];
 const native=Array.isArray(tab.input?.textDiffs)?tab.input.textDiffs:[];
 const registered=workingTabs.get(tab);
 if(registered){
 // Prefer authoritative native data if the host supplies it.
 return native.length?registered.filter(p=>native.some(n=>samePair(p,n))):registered;
 }
 const key=groupKey(tab.group),pending=pendingWorkingTabs.get(key);
 if(!pending||tab.input instanceof vscode.TabInputTextDiff)return [];
 const matches=native.length?native.some(n=>pending.pairs.some(p=>samePair(p,n))):matchesWorkingTitle(tab.label,pending.title)&&tab.isActive;
 if(matches&&(!pending.previous.has(tab)||tab.isActive)){
 const pairs=native.length?pending.pairs.filter(p=>native.some(n=>samePair(p,n))):pending.pairs;
 workingTabs.set(tab,pairs);pendingWorkingTabs.delete(key);return pairs;
 }
 return [];
}
const validId=id=>typeof id==='string'&&/^[a-f0-9]{40,64}$/.test(id);
const jj=async(root,args)=>(await exec('jj',['--no-pager','--color=never',...args],{cwd:root,maxBuffer:32*1024*1024,timeout:15000})).stdout;
function safePath(root,p){
 if(typeof p!=='string'||!p||p.includes('\0')||p.includes('\\')||p.split('/').some(x=>!x||x==='.'||x==='..')||path.isAbsolute(p)||/^[a-z]:/i.test(p))throw Error('Invalid repository path');
 const full=path.resolve(root,p),rel=path.relative(root,full);
 if(!rel||rel==='..'||rel.startsWith('..'+path.sep)||path.isAbsolute(rel))throw Error('Path outside repository');
 return full;
}
function revisionUri(root,rev,p,uriScheme=scheme){
 return vscode.Uri.file(safePath(root,p)).with({scheme:uriScheme,query:JSON.stringify({root,rev,p})});
}
function emptyRevisionUri(root,rev,p,uriScheme=scheme){
 return revisionUri(root,rev,p,uriScheme).with({query:JSON.stringify({root,rev,p,empty:true})});
}
function registerDiff(context){
 context.subscriptions.push(vscode.window.tabGroups.onDidChangeTabs(e=>{for(const tab of [...e.opened,...e.changed])workingDiffPairs(tab);void vscode.commands.executeCommand('jjGraphStudio.selection.refreshContext');}),{dispose(){pendingWorkingTabs.clear();}});
 const provider={
 async provideTextDocumentContent(uri){
 const {root,rev,p,empty}=JSON.parse(uri.query);
 if(!validId(rev))throw Error('Invalid revision');
 safePath(root,p);
 if(empty===true)return '';
 return jj(root,['--ignore-working-copy','file','show','-r',rev,'--','file:'+JSON.stringify(p)]);
 }
 };
 for(const uriScheme of [scheme,workingBaseScheme])context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(uriScheme,provider));
}
function revisionTitle(id,description){
 const first=typeof description==='string'?description.split(/\r?\n/,1)[0].trim():'';
 return first||id.slice(0,12);
}
async function readRevisionTitle(root,id){
 try{return revisionTitle(id,await jj(root,['--ignore-working-copy','log','--no-graph','-r',id,'-T','description']));}
 catch{return id.slice(0,12);}
}
async function openCommitDiff(cwd,id,compareFrom){
 if(!validId(id)||(compareFrom!==undefined&&!validId(compareFrom)))throw Error('Invalid commit ID');
 const root=(await jj(cwd,['root'])).trim();
 const info=(await jj(root,['log','--no-graph','-r',id,'-T','parents.map(|p| p.commit_id()).join(" ")'])).trim();
 const parents=info.split(/\s+/).filter(Boolean);
 if(!parents.length&&!compareFrom){vscode.window.showInformationMessage('Root revision has no parent changes.');return;}
 if(!parents.every(validId))throw Error('Could not determine parent revision');
 const parent=compareFrom||parents[0];
 const current=(await jj(root,['log','--no-graph','-r','@','-T','commit_id'])).trim();
 const template='status_char ++ "\\x1f" ++ if(status_char == "A", "", source.path()) ++ "\\x1f" ++ if(status_char == "D", "", target.path()) ++ "\\x1e"';
 const raw=await jj(root,['diff','--from',parent,'--to',id,'-T',template]);
 const entries=raw.split('\x1e').filter(Boolean).map(line=>{
 const fields=line.split('\x1f');
 if(fields.length!==3||!/^[MADRC]$/.test(fields[0]))throw Error('Unexpected JJ diff entry: '+line);
 const [status,before,after]=fields;return {status,before,after};
 });
 if(!entries.length){vscode.window.showInformationMessage('This change has no modified files.');return;}
 const rootReal=await fs.realpath(root);
 const working=!compareFrom&&current===id&&parents.length===1;
 const resources=[];
 for(const {before,after} of entries){
 const label=vscode.Uri.file(safePath(root,after||before));
 // An added file has no original URI in the native tab API unless we
 // supply a real, empty virtual document. Keep the actual parent identity.
 const left=before?revisionUri(root,parent,before,working?workingBaseScheme:scheme):working&&after?emptyRevisionUri(root,parent,after,workingBaseScheme):undefined;
 let right=after?revisionUri(root,id,after):undefined;
 if(!compareFrom&&after&&current===id){
 const full=safePath(root,after);
 try{
 const stat=await fs.lstat(full),real=await fs.realpath(full),relative=path.relative(rootReal,real);
 if(stat.isFile()&&!path.isAbsolute(relative)&&relative!=='..'&&!relative.startsWith('..'+path.sep))right=vscode.Uri.file(full);
 }catch{/* Missing or special file: preserve the read-only revision. */}
 }
 resources.push([label,left,right]);
 }
 const title=compareFrom
 ?(await readRevisionTitle(root,compareFrom))+' → '+(await readRevisionTitle(root,id))+' — Compare'
 :(current===id?'Working Copy (@)':await readRevisionTitle(root,id))+(parents.length>1?' · first parent':'')+' — Changes';
 const group=vscode.window.tabGroups.activeTabGroup;
 const previous=new Set(group.tabs);
 // Register expected pairs before opening, because the tab model may update
 // after the command returns. VS Code localizes and appends a file count.
 const pairs=resources.filter(r=>r[1]&&r[2]?.scheme==='file').map(r=>({original:r[1],modified:r[2]}));
 const pending={title,previous,pairs},key=groupKey(group);
 if(working)pendingWorkingTabs.set(key,pending);
 try{
 await vscode.commands.executeCommand('vscode.changes',title,resources);
 if(working){
 const g=vscode.window.tabGroups.activeTabGroup,tab=g.activeTab;
 if(tab&&groupKey(g)===key)workingDiffPairs(tab);
 void vscode.commands.executeCommand('jjGraphStudio.selection.refreshContext');
 }
 }finally{
 if(working)setTimeout(()=>{if(pendingWorkingTabs.get(key)===pending)pendingWorkingTabs.delete(key);},15000);
 }

}
async function openFileDiff(cwd,id,entry){
 if(!validId(id))throw Error('Invalid commit ID');
 const root=(await jj(cwd,['root'])).trim();
 const parents=(await jj(root,['log','--no-graph','-r',id,'-T','parents.map(|p| p.commit_id()).join(" ")'])).trim().split(/\s+/).filter(Boolean);
 if(!parents.length||!parents.every(validId))throw Error('No parent available for diff.');
 const parent=parents[0],before=entry.before,after=entry.after;
 const empty=emptyRevisionUri(root,id,after||before);
 const left=before?revisionUri(root,parent,before):emptyRevisionUri(root,parent,after);
 let right=after?revisionUri(root,id,after):empty;
 if(after&&(await jj(root,['log','--no-graph','-r','@','-T','commit_id'])).trim()===id){
 const full=safePath(root,after);
 try{const stat=await fs.lstat(full),real=await fs.realpath(full),rel=path.relative(await fs.realpath(root),real);if(stat.isFile()&&!path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep))right=vscode.Uri.file(full);}catch{}
 }
 await vscode.commands.executeCommand('vscode.diff',left,right,path.basename(after||before)+(parents.length>1?' · first parent':'')+' — JJ Changes');
}
module.exports={registerDiff,openCommitDiff,openFileDiff,safePath,revisionUri,workingDiffPairs,matchesWorkingTitle,revisionTitle,isRevisionScheme,workingBaseScheme,emptyRevisionUri};
