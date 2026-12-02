// File history and evolution are separate graph modes. No mutation is needed
// to browse either mode. Exact path matching does not imply rename ancestry.
const vscode=require('vscode');
const path=require('node:path');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const {safePath,revisionUri,emptyRevisionUri,openCommitDiff}=require('./diff');
const {repository}=require('./repository');
const run=promisify(execFile);
const valid=id=>typeof id==='string'&&/^[0-9a-f]{40,64}$/.test(id);
const revset='all() | ::remote_bookmarks()';
const jjAt=root=>async args=>(await run('jj',['--no-pager','--color=never',...args],{cwd:root,maxBuffer:32*1024*1024,timeout:60000})).stdout;
function selector(p){return 'file:'+JSON.stringify(p);}
const ids=raw=>raw.split(/\s+/).filter(Boolean).map(id=>{if(!valid(id))throw Error('Invalid revision in history');return id;});
async function fileHistoryIds(jj,p){
 return ids(await jj(['--ignore-working-copy','log','--no-graph','-r',revset,'-n','10001','-T','commit_id ++ "\\n"','--',selector(p)]));
}
const evolutionTemplate='commit.commit_id() ++ "\\x1f" ++ predecessors.map(|p| p.commit_id()).join(" ") ++ "\\x1f" ++ commit.committer().timestamp().format("%Y-%m-%d %H:%M:%S") ++ "\\x1f" ++ commit.change_id() ++ "\\x1f" ++ operation.description().first_line() ++ "\\x1e"';
function parseEvolution(raw){
 return raw.split('\x1e').filter(Boolean).map(line=>{
 const [id,parents,date,change,...op]=line.split('\x1f');
 if(!valid(id)||!change)throw Error('Unexpected evolution entry');
 return {id,parents:ids(parents),date,change,description:date+' · '+(op.join('\x1f')||id.slice(0,12)),bookmarks:[],remotes:[]};
 });
}
async function evolutionRows(jj,id){
 if(!valid(id))throw Error('Invalid revision');
 return parseEvolution(await jj(['--ignore-working-copy','evolog','--no-graph','-r',id,'-n','500','-T',evolutionTemplate]));
}
async function revisionInfo(jj,id){
 if(!valid(id))throw Error('Invalid revision');
 const raw=await jj(['--ignore-working-copy','log','--no-graph','-r',id,'-T','commit_id ++ "\\x1f" ++ change_id ++ "\\x1f" ++ parents.map(|p| p.commit_id()).join(" ") ++ "\\x1f" ++ if(conflict,"1","0")']);
 const [commit,change,parents,conflict]=raw.split('\x1f');
 if(commit!==id||!change||!['0','1'].includes(conflict))throw Error('Revision unavailable');
 return {id,change,parents:ids(parents),conflict:conflict==='1'};
}
function sameParents(a,b){return JSON.stringify(a.parents)===JSON.stringify(b.parents);}
async function pathExists(jj,id,p){
 const raw=await jj(['--ignore-working-copy','file','list','-r',id,'-T','path ++ "\\x1e"','--',selector(p)]);
 return raw.split('\x1e').includes(p);
}
async function openSnapshotFile(root,jj,from,to,p,{label='File History',firstParent=false}={}){
 safePath(root,p);
 const [left,right]=await Promise.all([pathExists(jj,from,p),pathExists(jj,to,p)]);
 if(!left&&!right){vscode.window.showInformationMessage('File is absent in both snapshots.');return;}
 const a=left?revisionUri(root,from,p):emptyRevisionUri(root,from,p);
 const b=right?revisionUri(root,to,p):emptyRevisionUri(root,to,p);
 await vscode.commands.executeCommand('vscode.diff',a,b,path.basename(p)+' — '+label+(firstParent?' (first parent)':''),{preview:true,preserveFocus:true});
}
async function openHistoryFile(root,id,p){
 const jj=jjAt(root),info=await revisionInfo(jj,id);
 if(!info.parents.length)return;
 return openSnapshotFile(root,jj,info.parents[0],id,p,{firstParent:info.parents.length>1});
}
async function openEvolutionDiff(root,from,to,p){
 const jj=jjAt(root),a=await revisionInfo(jj,from),b=await revisionInfo(jj,to);
 const same=sameParents(a,b);
 if(!same){
 const answer=await vscode.window.showInformationMessage('These versions have different parents. Native snapshot comparison may include unrelated changes from a rebase.',{modal:true},'Compare Snapshots');
 if(answer!=='Compare Snapshots')return;
 }
 if(p)return openSnapshotFile(root,jj,from,to,p,{label:same?'Evolution':'Evolution (snapshot comparison)'});
 return openCommitDiff(root,to,from);
}
async function checkSplit(jj,current,old){
 const [a,b]=await Promise.all([revisionInfo(jj,current),revisionInfo(jj,old)]);
 if(a.id===b.id||a.change!==b.change||a.conflict||b.conflict||a.parents.length!==1||!sameParents(a,b))throw Error('Split requires two conflict-free versions of the same change with identical single parents.');
 if((await jj(['--ignore-working-copy','log','--no-graph','-r','@ & mutable()','-T','commit_id'])).trim()!==current)throw Error('Only the current mutable working-copy change can be split in this version.');
 if((await jj(['--ignore-working-copy','log','--no-graph','-r',current+'+','-T','commit_id'])).trim())throw Error('Split currently requires a working-copy change with no descendants.');
 const versions=await evolutionRows(jj,current);
 if(!versions.some(r=>r.id===old))throw Error('Selected snapshot is no longer in the evolution history.');
 const delta=await jj(['--ignore-working-copy','diff','--summary','--from',old,'--to',current]);
 if(!delta.trim())throw Error('These snapshots have identical content.');
 const first=await jj(['--ignore-working-copy','diff','--summary','-r',old]);
 if(!first.trim())throw Error('The earlier snapshot contains no changes to split.');
 return a;
}
async function splitSnapshot(root,current,old,onChanged){
 return repository.withWrite(root,async()=>{
 const jj=jjAt(root);
 const dirty=()=>vscode.workspace.textDocuments.some(d=>d.isDirty&&d.uri.scheme==='file'&&(()=>{const rel=path.relative(root,d.uri.fsPath);return rel&&!path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep);})());
 if(dirty())throw Error('Save all repository files before splitting.');
 // Take a normal snapshot first, then confirm the exact selected version.
 if((await jj(['log','--no-graph','-r','@','-T','commit_id'])).trim()!==current)throw Error('Working copy changed. Refresh Evolution.');
 await checkSplit(jj,current,old);
 const description=await vscode.window.showInputBox({prompt:'Description for the new change (after the selected snapshot)',placeHolder:'Later changes'});
 if(description===undefined)return false;
 const choice=await vscode.window.showWarningMessage('Split working copy at '+old.slice(0,12)+'?',{modal:true,detail:'The original change retains its description and bookmarks. A new child receives the later changes. The final content must remain identical. This uses two JJ operations; if an operation fails, inspect the operation log before undoing.'},'Split Change');
 if(choice!=='Split Change')return false;
 if(dirty()||(await jj(['log','--no-graph','-r','@','-T','commit_id'])).trim()!==current)throw Error('Working copy changed. Refresh Evolution.');
 await checkSplit(jj,current,old);
 let started=false;
 try{
 await jj(['new',current,'-m',description]);started=true;
 const child=(await jj(['--ignore-working-copy','log','--no-graph','-r','@','-T','commit_id'])).trim();
 const childInfo=await revisionInfo(jj,child);
 if(childInfo.parents.length!==1||childInfo.parents[0]!==current||childInfo.conflict)throw Error('New child could not be verified.');
 if(dirty()||(await jj(['log','--no-graph','-r','@','-T','commit_id'])).trim()!==child)throw Error('Working copy changed before restore.');
 await jj(['restore','--from',old,'--to',current,'--restore-descendants']);
 const final=(await jj(['--ignore-working-copy','log','--no-graph','-r','@','-T','commit_id'])).trim(),info=await revisionInfo(jj,final);
 if(info.conflict||info.change!==childInfo.change||info.parents.length!==1)throw Error('Could not verify final child.');
 const parent=await revisionInfo(jj,info.parents[0]),original=await revisionInfo(jj,current);
 if(parent.change!==original.change||!sameParents(parent,original)||parent.conflict)throw Error('Could not verify preserved original change.');
 if((await jj(['--ignore-working-copy','diff','--summary','--from',current,'--to',final])).trim()||(await jj(['--ignore-working-copy','diff','--summary','--from',old,'--to',parent.id])).trim())throw Error('Snapshot verification failed.');
 vscode.window.showInformationMessage('Split complete. Both snapshot contents verified.');
 return true;
 }catch(e){if(started)throw Error(String(e.stderr||e.message||e)+' A split operation already ran; inspect jj op log before undoing.');throw e;}
 finally{onChanged(root);}
 });
}
module.exports={jjAt,revset,fileHistoryIds,parseEvolution,evolutionRows,revisionInfo,sameParents,openHistoryFile,openEvolutionDiff,checkSplit,splitSnapshot};
