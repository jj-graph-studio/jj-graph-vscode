const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const exec=promisify(execFile);
const {TextDecoder}=require('node:util');
const valid=id=>typeof id==='string'&&/^[a-f0-9]{40,64}$/.test(id);
const lines=s=>s.match(/[^\n]*\n|[^\n]+$/g)||[];
function decode(bytes){return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);}
function selectedText(before,after,patch,ranges){
 const a=lines(before),b=lines(after);
 const hunks=[];
 for(const match of patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)){
 const n=Number(match[2]??1),m=Number(match[4]??1);
 const old=Number(match[1])-(n?1:0),next=Number(match[3])-(m?1:0);
 if(old<0||next<0||old+n>a.length||next+m>b.length)throw Error('Invalid diff range.');
 hunks.push({old,n,next,m});
 }
 if(!hunks.length)throw Error('No supported text changes.');
 let pos=0,full=[],result=[],count=0;
 for(const h of hunks){
 if(h.old<pos)throw Error('Overlapping diff ranges.');
 const unchanged=a.slice(pos,h.old);full.push(...unchanged,...b.slice(h.next,h.next+h.m));result.push(...unchanged);
 const selected=Array.from({length:h.m},(_,i)=>ranges.some(r=>h.next+i>=r.start&&h.next+i<r.end));
 const picked=selected.filter(Boolean).length;
 if(!h.m){
 // A deletion has no right-hand line. Select across its insertion point,
 // not merely an adjacent changed line.
 const chosen=ranges.some(r=>r.start<h.next&&r.end>h.next);
 if(chosen)count++;else result.push(...a.slice(h.old,h.old+h.n));
 }else if(!picked){result.push(...a.slice(h.old,h.old+h.n));}
 else if(picked===h.m){result.push(...b.slice(h.next,h.next+h.m));count++;}
 else if(h.n===h.m){
 // Same-size replacement: pair corresponding lines.
 for(let i=0;i<h.m;i++)result.push(selected[i]?b[h.next+i]:a[h.old+i]);count++;
 }else{
 // Like VS Code stage-selected-ranges, unequal replacements remove the
 // original block and introduce only the chosen new lines. A pure insertion
 // is the same case with an empty original block.
 for(let i=0;i<h.m;i++)if(selected[i])result.push(b[h.next+i]);count++;
 }
 pos=h.old+h.n;
 }
 full.push(...a.slice(pos));result.push(...a.slice(pos));
 if(full.join('')!==after)throw Error('Diff does not match the current file.');
 if(!count)throw Error('Select at least one changed line on the right side.');
 return {text:result.join(''),count};
}
async function checkedFile(root,p,absent=false){
 if(!p||p.includes('\\')||p.includes('\0')||p.split('/').some(s=>!s||s==='.'||s==='..')||path.isAbsolute(p))throw Error('Invalid file path.');
 const base=await fs.realpath(root),file=path.resolve(base,p),rel=path.relative(base,file);
 if(!rel||rel.startsWith('..'+path.sep)||rel==='..'||path.isAbsolute(rel))throw Error('Path outside diff directory.');
 if(absent){
 // Verify missing parent-side file rather than accepting an arbitrary
 // read error as an empty file. Reject symlinks and path aliases.
 let dir=base;
 for(const part of p.split('/').slice(0,-1)){
 dir=path.join(dir,part);
 let stat;
 try{stat=await fs.lstat(dir);}catch(e){if(e.code==='ENOENT')return file;throw e;}
 if(!stat.isDirectory()||await fs.realpath(dir)!==dir)throw Error('Invalid original directory.');
 }
 try{await fs.lstat(file);}catch(e){if(e.code==='ENOENT')return file;throw e;}
 throw Error('Expected a newly added file, but the original exists.');
 }
 const st=await fs.lstat(file),real=await fs.realpath(file);
 if(!st.isFile()||real!==file)throw Error('Only regular files are supported.');
 return file;
}
// JJ launches this helper with its temporary original and modified trees.
// It never edits the user's actual working-copy file.
async function runTool(planFile,left,right){
 const plan=JSON.parse(await fs.readFile(planFile,'utf8'));
 const added=plan.added===true;
 const a=await checkedFile(left,plan.path,added),b=await checkedFile(right,plan.path);
 if(a===b)throw Error('Diff directories must differ.');
 const [oldBytes,newBytes]=await Promise.all([added?Buffer.alloc(0):fs.readFile(a),fs.readFile(b)]);
 if(!oldBytes.equals(Buffer.from(plan.before,'base64'))||!newBytes.equals(Buffer.from(plan.after,'base64')))throw Error('JJ diff changed since selection; no changes applied.');
 await fs.writeFile(b,Buffer.from(plan.selected,'base64'));
 await fs.writeFile(planFile+'.applied','ok',{mode:0o600});
}
function registerSelection(context,onChanged=()=>{}){
 const vscode=require('vscode');
 const {safePath,isRevisionScheme}=require('./diff');
 const {writeWithImmutable}=require('./actions');
 const {repository}=require('./repository');
 let busy=false,lastSelection=null;
 function activeTab(){return vscode.window.tabGroups.activeTabGroup.activeTab;}
 function candidatePairs(tab){
 if(!tab)return [];
 const input=tab.input;
 return input instanceof vscode.TabInputTextDiff?[input]:[...(Array.isArray(input?.textDiffs)?input.textDiffs:[]),...require('./diff').workingDiffPairs(tab)];
 }
 function workingPair(pair){return isRevisionScheme(pair.original?.scheme)&&pair.modified?.scheme==='file';}
 function target(editor=vscode.window.activeTextEditor,tab=activeTab()){
 if(!editor||!tab||editor.document.uri.scheme!=='file')return null;
 const uri=editor.document.uri.toString();
 const pairs=[...new Map(candidatePairs(tab).filter(pair=>workingPair(pair)&&pair.modified.toString()===uri).map(pair=>[pair.original.toString(),pair])).values()];
 if(pairs.length!==1)return null;
 let info;try{info=JSON.parse(pairs[0].original.query);}catch{return null;}
 if(!info||!valid(info.rev)||typeof info.root!=='string'||typeof info.p!=='string')return null;
 try{if(vscode.Uri.file(safePath(info.root,info.p)).toString()!==uri)return null;}catch{return null;}
 return {editor,info};
 }
 function update(){
 const tab=activeTab(),t=target();
 const multi=!!tab&&!(tab.input instanceof vscode.TabInputTextDiff)&&candidatePairs(tab).some(workingPair);
 void vscode.commands.executeCommand('setContext','jjGraphStudio.selectionDiff',!!t);
 void vscode.commands.executeCommand('setContext','jjGraphStudio.workingMultiDiff',multi);
 }
 function selectionChanged(event){
 const tab=activeTab(),editor=event.textEditor;
 // The selected embedded editor may be published before activeTextEditor.
 // Remember it only for this exact tab, never for another editor or file.
 lastSelection=target(editor,tab)?{tab,editor}:null;
 const multi=!!tab&&!(tab.input instanceof vscode.TabInputTextDiff)&&candidatePairs(tab).some(workingPair);
 void vscode.commands.executeCommand('setContext','jjGraphStudio.selectionDiff',!!lastSelection);
 void vscode.commands.executeCommand('setContext','jjGraphStudio.workingMultiDiff',multi);
 }
 function commandTarget(uri){
 const tab=activeTab(),editor=vscode.window.activeTextEditor;
 // The editor context menu supplies the URI of the document clicked.
 // Never act on a different file, even if the active editor lags behind.
 const requested=uri&&typeof uri.scheme==='string'?uri.toString():null;
 if(requested&&uri.scheme!=='file')return null;
 if(editor&&(!requested||editor.document.uri.toString()===requested)){
 const t=target(editor,tab);if(t)return t;
 }
 if(requested&&lastSelection?.tab===tab&&lastSelection.editor.document.uri.toString()===requested){const t=target(lastSelection.editor,tab);if(t)return t;}
 // Embedded editors may be visible before activeTextEditor is synchronized.
 // Only use a unique editor for the exact context-menu document URI.
 if(requested){const matching=(vscode.window.visibleTextEditors||[]).filter(e=>e.document.uri.toString()===requested&&e.selections.some(s=>!s.isEmpty)).map(e=>target(e,tab)).filter(Boolean);if(matching.length===1)return matching[0];}
 return null;
 }
 context.subscriptions.push(vscode.commands.registerCommand('jjGraphStudio.selection.refreshContext',update),vscode.window.onDidChangeActiveTextEditor(update),vscode.window.onDidChangeTextEditorSelection(selectionChanged),vscode.window.tabGroups.onDidChangeTabs(update),vscode.window.tabGroups.onDidChangeTabGroups(update));
 update();
 async function move(kind,uri){
 if(busy||!vscode.workspace.isTrusted)return;
 const t=commandTarget(uri);if(!t){vscode.window.showWarningMessage('Cannot identify the selected JJ diff. Reopen Working Copy Changes and select the modified lines again.');return;}
 const {editor,info}=t,doc=editor.document,root=info.root,p=info.p;
 const ranges=editor.selections.filter(s=>!s.isEmpty).map(s=>({start:s.start.line,end:s.end.line+(s.end.character>0?1:0)})).filter(r=>r.end>r.start);
 if(!ranges.length){vscode.window.showInformationMessage('Select the changed lines first.');return;}
 busy=true;let dir,release;
 const env={...process.env,ELECTRON_RUN_AS_NODE:'1'};
 const jj=async(args,encoding='utf8')=>(await exec('jj',['--no-pager','--color=never',...args],{cwd:root,encoding,maxBuffer:16*1024*1024,timeout:30000,env})).stdout;
 try{
 release=await repository.acquire(root);
 const id=(await jj(['log','--no-graph','-r','@','-T','commit_id'])).trim();
 if(!valid(id))throw Error('Could not determine the working copy.');
 const readParent=async()=> (await jj(['log','--no-graph','-r',id,'-T','parents.map(|p| p.commit_id()).join(" ")'])).trim();
 if(await readParent()!==info.rev)throw Error('Only current single-parent working-copy diffs are supported. Reopen the diff.');
 const conflicted=(await jj(['log','--no-graph','-r',id,'-T','if(conflict, "1", "0")'])).trim();
 if(conflicted!=='0')throw Error('Resolve conflicts before moving selected changes.');
 const file=await checkedFile(root,p);
 const added=info.empty===true;
 const fileset='file:'+JSON.stringify(p);
 if(added){
 const existing=await jj(['--ignore-working-copy','file','list','-r',info.rev,'-T','path ++ "\\x1e"','--',fileset]);
 if(existing.length)throw Error('The original file exists. Reopen the diff.');
 }
 const parentBytes=added?Buffer.alloc(0):await jj(['--ignore-working-copy','file','show','-r',info.rev,'--',fileset],'buffer');
 const currentBytes=await jj(['--ignore-working-copy','file','show','-r',id,'--','file:'+JSON.stringify(p)],'buffer');
 const before=decode(parentBytes),after=decode(currentBytes);
 if(before.includes('\0')||after.includes('\0')||!Buffer.from(before).equals(parentBytes)||!Buffer.from(after).equals(currentBytes))throw Error('Only UTF-8 text files are supported.');
 if(doc.isDirty||doc.getText()!==after||!(await fs.readFile(file)).equals(currentBytes))throw Error('Save and reopen the current diff first.');
 const verify=async()=>{
 if((await jj(['log','--no-graph','-r','@','-T','commit_id'])).trim()!==id||await readParent()!==info.rev||doc.isDirty||doc.getText()!==after||!(await fs.readFile(file)).equals(currentBytes))throw Error('Working copy changed. Reopen the diff and select again.');
 if(vscode.workspace.textDocuments.some(d=>d.isDirty&&d.uri.scheme==='file'&&(()=>{const r=path.relative(root,d.uri.fsPath);return r&&!path.isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+path.sep);})()))throw Error('Save all files in this repository first.');
 };
 await verify();
 dir=await fs.mkdtemp(path.join(os.tmpdir(),'jj-graph-selection-'));
 const left=path.join(dir,'before'),right=path.join(dir,'after');
 await fs.writeFile(left,parentBytes,{mode:0o600});await fs.writeFile(right,currentBytes,{mode:0o600});
 let patch='';
 try{patch=(await exec('git',['diff','--no-index','--no-ext-diff','--no-textconv','--no-color','--no-indent-heuristic','--diff-algorithm=myers','--unified=0','--text','--',left,right],{cwd:dir,maxBuffer:16*1024*1024,timeout:15000})).stdout;}
 catch(e){if(e.code!==1)throw e;patch=e.stdout;}
 const plan=selectedText(before,after,patch,ranges);
 await verify();
 const planFile=path.join(dir,'selection.json');
 await fs.writeFile(planFile,JSON.stringify({path:p,added,before:parentBytes.toString('base64'),after:currentBytes.toString('base64'),selected:Buffer.from(plan.text).toString('base64')}),{mode:0o600});
 let node;
 for(const candidate of [...new Set([process.execPath,'node'])]){
 try{const {stdout}=await exec(candidate,['-p','process.versions.node'],{env,timeout:5000});if(/^\d+\.\d+\.\d+/.test(stdout.trim())){node=candidate;break;}}catch{}
 }
 if(!node)throw Error('A compatible Node.js executable is required for selected changes.');
 const key='merge-tools.jj-graph-selection.';
 const args=['--config',key+'program='+JSON.stringify(node),'--config',key+'edit-args='+JSON.stringify([__filename,planFile,'$left','$right']),'squash','--from',id,kind==='before'?'--insert-before':'--insert-after',id,'--keep-emptied','-m','','--tool','jj-graph-selection','--','file:'+JSON.stringify(p)];
 await verify();
 const done=await writeWithImmutable(a=>jj(a),args,verify);
 if(done!==null){
 await fs.access(planFile+'.applied');
 onChanged(root);
 }
 }catch(e){vscode.window.showErrorMessage('JJ Selected Changes: '+String(e.stderr||e.message||e));}
 finally{release?.();busy=false;if(dir)await fs.rm(dir,{recursive:true,force:true}).catch(()=>{});update();}
 }
 for(const kind of ['before','after'])context.subscriptions.push(vscode.commands.registerCommand('jjGraphStudio.selection.'+kind,uri=>move(kind,uri)));
}
if(require.main===module)runTool(...process.argv.slice(2)).catch(e=>{process.stderr.write(String(e.message||e)+'\n');process.exitCode=1;});
module.exports={selectedText,registerSelection,runTool};
