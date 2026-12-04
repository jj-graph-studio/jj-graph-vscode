const vscode=require('vscode');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const {randomBytes}=require('node:crypto');
const fs=require('node:fs/promises');
const path=require('node:path');
const {lanes,graphPaths,workingCopyColor,graphHighlightCss}=require('./graph');
const {repository,createRefreshQueue}=require('./repository');
const {registerDiff,openCommitDiff,openFileDiff}=require('./diff');
const {registerScm,readDetails}=require('./scm');
const {registerSelection}=require('./selection');
const {detailCache}=require('./commitHover');
const {registerDescribe}=require('./describe');
const {runAction,writeWithImmutable,runBookmarkAction,runBatch,connectedDag}=require('./actions');
const {createSettings,css:settingsCss,markup:settingsMarkup,initSettings}=require('./settings');
const run=promisify(execFile);
const {registerMiniGraph}=require('./miniGraph');
const {fetchBranches}=require('./fetch');
function activate(context){
 registerDiff(context);
 const openDescribe=registerDescribe(context);
 const panels=new Map(),panelRefreshers=new Map(),nativePanels=new Map();
 for(const name of ["openDiff","compare","describe","edit","child","before","after","squash","duplicate","rebase","copy","copyMany","bookmark","abandon","refChild","refEdit","refRename","refPush","refTrack","refUntrack","refCopy","refDelete","evolution"])context.subscriptions.push(vscode.commands.registerCommand('jjGraphStudio.big.'+name,ctx=>{if(ctx?.webview==='jjGraphStudio'&&typeof ctx.jjBigPanel==='string')return nativePanels.get(ctx.jjBigPanel)?.(name,ctx);}));
 let refreshMini=()=>{},refreshScm=()=>{};
 const refreshGraphs=(cwd,origin)=>{refreshScm();refreshMini();for(const refresh of panelRefreshers.values())if(refresh!==origin)void refresh();};
 refreshMini=registerMiniGraph(context,openDescribe,refreshGraphs);
 refreshScm=registerScm(context,refreshGraphs,openDescribe);
 registerSelection(context,refreshGraphs);
 const status=vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left,-100);
 status.name='JJ Graph Studio';
 status.text='$(git-graph) JJ Graph';
 status.tooltip='Open JJ Graph Studio';
 status.command='jjGraphStudio.open';
 context.subscriptions.push(status);
 const updateStatus=()=>{if(vscode.workspace.workspaceFolders?.length)status.show();else status.hide();};
 context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(updateStatus));
 updateStatus();
 context.subscriptions.push(vscode.commands.registerCommand('jjGraphStudio.open',async()=>{
 const folders=vscode.workspace.workspaceFolders;
 if(!folders?.length)return vscode.window.showErrorMessage('Open a JJ workspace first.');
 const folder=folders.length===1?folders[0]:await vscode.window.showWorkspaceFolderPick();
 if(!folder)return;
 const cwd=folder.uri.fsPath;
 const existing=panels.get(cwd);
 if(existing){existing.reveal(vscode.ViewColumn.One);return;}
 const panel=vscode.window.createWebviewPanel('jjGraphStudio','JJ Graph Studio',vscode.ViewColumn.One,{enableScripts:true,retainContextWhenHidden:true});
 panel.iconPath={light:vscode.Uri.joinPath(context.extensionUri,'media','graph-tab-light.svg'),dark:vscode.Uri.joinPath(context.extensionUri,'media','graph-tab-dark.svg')};
 panels.set(cwd,panel);
 const jj=async(args)=>(await run('jj',['--no-pager','--color=never',...args],{cwd,maxBuffer:16*1024*1024})).stdout;
 const git=async(args)=>(await run('git',args,{cwd,maxBuffer:16*1024*1024})).stdout;
 const template='commit_id ++ "\\x1f" ++ change_id.short() ++ "\\x1f" ++ parents.map(|p| p.commit_id()).join(" ") ++ "\\x1f" ++ description.first_line() ++ "\\x1f" ++ author.name() ++ "\\x1f" ++ author.timestamp().format("%Y-%m-%d %H:%M") ++ "\\x1f" ++ local_bookmarks.map(|b| b.name()).join(" ") ++ "\\x1f" ++ remote_bookmarks.map(|b| b.name() ++ "@" ++ b.remote()).join(" ") ++ "\\x1f" ++ if(current_working_copy, "@", "") ++ "\\x1f" ++ if(conflict, "1", "0") ++ "\\x1f" ++ if(parents.any(|p| p.conflict()), "1", "0") ++ "\\x1e"';
 let revset='all()',disposed=false,timer,actionBusy=false,lastRaw=null,pendingConfirm=null,pendingSquash=null,pendingSquashConfirm=null,visibleRows=new Map();
 const send=m=>{if(!disposed)return panel.webview.postMessage(m);};
 const error=e=>send({type:'error',message:e.stderr||e.message});
 const refresh=createRefreshQueue(async isCurrent=>{
 if(disposed)return;
 try{
 const effectiveRevset=revset.trim()==='all()'?'all() | ::remote_bookmarks()':revset;
 const raw=await jj(['log','--no-graph','-r',effectiveRevset,'-n','500','-T',template]);
 if(!isCurrent()||disposed)return;
 if(lastRaw===raw){send({type:'refreshUnchanged'});return;}
 const rows=raw.split('\x1e').filter(Boolean).map(line=>{const [id,change,parents,description,author,date,bookmarks,remotes,current,conflict,parentConflict]=line.split('\x1f');return {id,change,parents:parents.split(' ').filter(Boolean),description,author,date,bookmarks,remotes,current,conflict:conflict==='1',resolvedConflict:conflict==='0'&&parentConflict==='1'};});
 if(isCurrent()&&!disposed){
 visibleRows=new Map(rows.map(r=>[r.id,r]));
 if(pendingSquash&&pendingSquash.ids.some(id=>!visibleRows.has(id))){finishSquash(null);send({type:'squashClear'});}
 if(await send({type:'rows',rows:lanes(rows)})&&isCurrent()&&!disposed)lastRaw=raw;
 }
 }catch(e){if(isCurrent()&&!disposed){lastRaw=null;error(e);}}
 });
 panelRefreshers.set(cwd,refresh);
 async function afterMutation(){refreshGraphs(cwd,refresh);await refresh();}
 const confirmAbandon=entries=>new Promise(resolve=>{
 if(disposed){resolve(false);return;}
 pendingConfirm=resolve;send({type:'abandonPreview',ids:entries.map(e=>e.id),count:entries.length});
 });
 function finishSquash(target){if(!pendingSquash)return;const {resolve}=pendingSquash;pendingSquash=null;resolve(target);}
 const pickTarget=(ids,action)=>new Promise(resolve=>{
 if(disposed||ids.some(id=>!visibleRows.has(id)||/^0+$/.test(id))){resolve(null);return;}
 pendingSquash={ids,action,resolve};
 send({type:'squashStart',id:ids[0],ids,action});
 });
 const pickSquash=id=>pickTarget([id],'squash');
 function finishSquashConfirm(confirmed){if(!pendingSquashConfirm)return;const resolve=pendingSquashConfirm;pendingSquashConfirm=null;resolve(confirmed);}
 const confirmSquash=details=>new Promise(resolve=>{if(disposed){resolve(false);return;}pendingSquashConfirm=resolve;send({type:'squashConfirmShow',...details});});
 const settings=createSettings(jj,git);
 const configFiles=new Set();
 async function openConfig(){
 const scope=await vscode.window.showQuickPick([
 {label:'Repository Config',description:'Only this repository',flag:'--repo'},
 {label:'User Config',description:'All JJ repositories',flag:'--user'}
 ],{title:'JJ Config',placeHolder:'Select configuration scope'});
 if(!scope||disposed)return;
 const raw=(await jj(['config','path',scope.flag])).trim();
 const paths=raw.split(/\r?\n/).filter(Boolean);
 if(!paths.length||paths.some(p=>!path.isAbsolute(p)))throw Error('JJ did not return a valid absolute config path.');
 const selected=paths.length===1?paths[0]:await vscode.window.showQuickPick(paths,{title:'Select config file'});
 if(!selected||disposed)return;
 let stat;
 try{stat=await fs.stat(selected);}catch(e){if(e.code!=='ENOENT')throw e;}
 if(stat?.isDirectory()){
 const entries=(await fs.readdir(selected,{withFileTypes:true})).filter(e=>e.isFile()&&e.name.endsWith('.toml')).map(e=>path.join(selected,e.name)).sort();
 const chosen=await vscode.window.showQuickPick([...entries.map(file=>({label:path.basename(file),file})),{label:'Create config.toml',file:path.join(selected,'config.toml')}],{title:'Select config file'});
 if(!chosen)return;
 await openConfigFile(chosen.file);
 }else await openConfigFile(selected);
 }
 async function openConfigFile(file){
 await fs.mkdir(path.dirname(file),{recursive:true});
 try{const handle=await fs.open(file,'wx');await handle.close();}catch(e){if(e.code!=='EEXIST')throw e;}
 if(!(await fs.stat(file)).isFile())throw Error('Config path is not a file.');
 const uri=vscode.Uri.file(file);
 configFiles.add(uri.toString());
 const doc=await vscode.workspace.openTextDocument(uri);
 await vscode.window.showTextDocument(doc,{preview:false,viewColumn:vscode.ViewColumn.One});
 }
 const configSave=vscode.workspace.onDidSaveTextDocument(doc=>{if(configFiles.has(doc.uri.toString()))refresh();});
 const panelKey=randomBytes(16).toString('hex');
 const details=detailCache(id=>readDetails(cwd,id));
 async function handleMessage(m){
 if(m.type==='fetch'){
 if(disposed||actionBusy||pendingSquash||pendingConfirm||pendingSquashConfirm||!vscode.workspace.isTrusted)return;
 actionBusy=true;send({type:'fetchBusy',busy:true});
 try{if(await fetchBranches(cwd,{alive:()=>!disposed}))await afterMutation();}
 catch(e){vscode.window.showErrorMessage('JJ Fetch: '+String(e.stderr||e.message));await afterMutation();}
 finally{actionBusy=false;send({type:'fetchBusy',busy:false});}return;
 }
 if(m.type==='commitDetails'||m.type==='detailFile'){
 if(!visibleRows.has(m.id)||actionBusy)return;
 try{const d=await details(m.id);
 if(m.type==='detailFile'){const file=d.files[m.index];if(file)await openFileDiff(cwd,m.id,file);}
 else send({type:m.type,id:m.id,token:m.token,details:d});
 }catch(e){if(m.type==='commitDetails')send({type:m.type,id:m.id,token:m.token,error:String(e.stderr||e.message)});else if(m.type==='detailFile')vscode.window.showErrorMessage('JJ Graph: '+String(e.stderr||e.message));}return;
 }
 if(['settingsRead','settingsIdentity','settingsRemote','config'].includes(m.type)){
 if(actionBusy){send({type:'settingsError',message:'Another operation is running.'});return;}actionBusy=true;
 try{
 if(m.type==='config')await openConfig();
 if(m.type==='settingsIdentity')await repository.withWrite(cwd,()=>settings.updateIdentity(m));
 if(m.type==='settingsRemote')await repository.withWrite(cwd,()=>settings.updateRemote(m));
 send({type:'settingsData',data:await settings.read()});
 if(m.type==='settingsIdentity'||m.type==='settingsRemote')await afterMutation();
 }catch(e){send({type:'settingsError',message:String(e.stderr||e.message)});try{send({type:'settingsData',data:await settings.read()});send({type:'settingsError',message:String(e.stderr||e.message)});}catch{}}
 finally{actionBusy=false;}return;
 }
 if(m.type==='squashConfirm'){finishSquashConfirm(m.confirm===true);return;}
 if(m.type==='squashCancel'){finishSquash(null);return;}
 if(m.type==='squashTarget'){
 if(!pendingSquash)return;
 const sources=pendingSquash.ids.map(id=>visibleRows.get(id)),target=visibleRows.get(m.id);
 if(sources.some(r=>!r)||!target||pendingSquash.ids.includes(target.id)||(pendingSquash.action==='squash'&&/^0+$/.test(target.id))){send({type:'squashRetry'});return;}
 const relation=sources.some(r=>r.parents.includes(target.id))?'Parent':sources.some(r=>target.parents.includes(r.id))?'Child':'Other';
 finishSquash({rev:target.id,label:target.change||target.id.slice(0,12),relation});
 return;
 }
 if(m.type==='refresh'){if(typeof m.revset==='string'&&m.revset.trim())revset=m.revset;lastRaw=null;await refresh();}
 if(m.type==='abandonConfirm'&&pendingConfirm){const resolve=pendingConfirm;pendingConfirm=null;resolve(m.confirm===true);return;}
 if(m.type==='history'&&['undo','redo'].includes(m.action)){if(actionBusy)return;actionBusy=true;try{if(await repository.withWrite(cwd,()=>writeWithImmutable(jj,[m.action]))!==null)await afterMutation();}catch(e){vscode.window.showErrorMessage('JJ Graph: '+(e.stderr||e.message));}finally{actionBusy=false;}return;}
 if(m.type==='bookmarkAction'){if(actionBusy)return;actionBusy=true;try{if(await repository.withWrite(cwd,()=>runBookmarkAction(jj,m.id,m.name,m.remote,m.action,git)))await afterMutation();}catch(e){vscode.window.showErrorMessage('JJ Graph: '+(e.stderr||e.message));}finally{actionBusy=false;}return;}
 if(m.type==='batch'||m.type==='merge'||m.type==='dragRebase'){
 const dragging=m.type==='dragRebase';
 const clearDrag=()=>{if(dragging)send({type:'squashClear'});};
 if(actionBusy){send({type:'mergeClear'});clearDrag();return;}
 const ids=m.ids,action=dragging?(ids?.length===1?'rebaseTree':'rebase'):m.type==='merge'?'merge':m.action;
 if(!Array.isArray(ids)||ids.length<1||ids.length>500||new Set(ids).size!==ids.length||ids.some(id=>!visibleRows.has(id))){send({type:'mergeClear'});clearDrag();return;}
 if(!['duplicate','squash','rebase','abandon','merge','compare','rebaseTree'].includes(action)||(!dragging&&action==='rebaseTree')){clearDrag();return;}
 const dropTarget=dragging&&visibleRows.get(m.target);
 if(dragging&&(!dropTarget||ids.includes(dropTarget.id)||ids.some(id=>/^0+$/.test(id)))){clearDrag();return;}
 actionBusy=true;
 try{
 if(action==='compare'){
 if(ids.length!==2)throw Error('Select exactly two commits.');
 const ordered=[...visibleRows.keys()].filter(id=>ids.includes(id));
 await openCommitDiff(cwd,ordered[0],ordered[1]);
 }else if(await repository.withWrite(cwd,()=>runBatch(jj,ids,action,{confirmAbandon,pickTarget:dragging?async()=>({rev:dropTarget.id,label:dropTarget.change||dropTarget.id.slice(0,12),relation:'Drop target'}):pickTarget,confirmTarget:confirmSquash})))await afterMutation();
 }catch(e){vscode.window.showErrorMessage('JJ Graph: '+(e.stderr||e.message));}
 finally{actionBusy=false;finishSquash(null);finishSquashConfirm(false);send({type:'squashClear'});send({type:'abandonClear'});send({type:'mergeClear'});}
 return;
 }
 if(m.type==='action'){if(actionBusy)return;actionBusy=true;try{if(m.action==='describe'){await openDescribe(jj,m.id,cwd,async write=>{if(actionBusy)throw Error('Another JJ operation is running. Save again when it finishes.');actionBusy=true;try{await repository.withWrite(cwd,write);refreshGraphs(cwd,refresh);if(!disposed)await refresh();}finally{actionBusy=false;}});}else if(await repository.withWrite(cwd,()=>runAction(jj,m.id,m.action,confirmAbandon,pickSquash,confirmSquash)))await afterMutation();}catch(e){vscode.window.showErrorMessage('JJ Graph: '+(e.stderr||e.message));}finally{actionBusy=false;finishSquash(null);finishSquashConfirm(false);send({type:'squashClear'});send({type:'abandonClear'});}}
 if(m.type==='copyChanges'){
 if(actionBusy||!Array.isArray(m.ids)||m.ids.length<2||m.ids.length>500)return;
 const ids=new Set(m.ids);if(ids.size!==m.ids.length||[...ids].some(id=>!visibleRows.has(id)))return;
 try{const changes=[];for(const id of visibleRows.keys())if(ids.has(id))changes.push((await jj(['log','--no-graph','-r',id,'-T','change_id'])).trim());await vscode.env.clipboard.writeText(changes.join('\n'));}catch(e){vscode.window.showErrorMessage('JJ Graph: '+(e.stderr||e.message));}return;
 }
 if(m.type==='openDiff'){if(actionBusy)return;try{await openCommitDiff(cwd,m.id);}catch(e){vscode.window.showErrorMessage('JJ Graph: '+(e.stderr||e.message));}}

 }
 const subscription=panel.webview.onDidReceiveMessage(handleMessage);
 nativePanels.set(panelKey,async(name,ctx)=>{
 if(disposed||!panel.active||actionBusy||pendingSquash||pendingConfirm||pendingSquashConfirm)return;
 let ids;try{ids=JSON.parse(ctx.jjBigIds);}catch{return;}
 if(!Array.isArray(ids)||!ids.length||ids.length>500||new Set(ids).size!==ids.length||!ids.includes(ctx.jjBigClicked)||ids.some(id=>typeof id!=='string'||!visibleRows.has(id)))return;
 const id=ctx.jjBigClicked;
 if(ctx.webviewSection==='jjBigBookmark'){
 const action={refChild:'child',refEdit:'edit',refRename:'rename',refPush:'push',refTrack:'track',refUntrack:'untrack',refCopy:'copy',refDelete:'delete'}[name];
 const r=visibleRows.get(id),remote=ctx.jjBigRemoteName||null,bookmark=ctx.jjBigBookmark;
 if(!action||typeof bookmark!=='string'||(remote!==null&&typeof remote!=='string'))return;
 if(remote?!String(r.remotes||'').split(' ').includes(bookmark+'@'+remote):!String(r.bookmarks||'').split(' ').includes(bookmark))return;
 if((remote&&['rename','push'].includes(action))||(!remote&&['track','untrack'].includes(action)))return;
 return handleMessage({type:'bookmarkAction',id,name:bookmark,remote,action});
 }
 if(ctx.webviewSection!=='jjBigCommit')return;
 if(name==='evolution'&&ids.length===1)return vscode.commands.executeCommand('jjGraphStudio.history.evolution',cwd,id);
 if(name==='openDiff'&&ids.length===1)return handleMessage({type:'openDiff',id});
 if(name==='copyMany'&&ids.length>1)return handleMessage({type:'copyChanges',ids});
 if(name==='compare'&&ids.length===2)return handleMessage({type:'batch',action:'compare',ids});
 if(name==='rebase'||(ids.length>1&&['squash','duplicate','abandon'].includes(name)))return handleMessage({type:'batch',action:name,ids});
 if(ids.length===1&&['describe','edit','child','before','after','squash','duplicate','copy','bookmark','abandon'].includes(name))return handleMessage({type:'action',id,action:name});
 });
 const watcher=vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder,'**/*'));
 const changed=uri=>{if(/[\\/](\.git|\.jj|node_modules)[\\/]/.test(uri.fsPath))return;clearTimeout(timer);timer=setTimeout(refresh,800);};
 watcher.onDidChange(changed);watcher.onDidCreate(changed);watcher.onDidDelete(changed);
 panel.onDidChangeViewState(e=>{if(e.webviewPanel.active)refresh();});
 panel.onDidDispose(()=>{panels.delete(cwd);panelRefreshers.delete(cwd);nativePanels.delete(panelKey);disposed=true;finishSquash(null);finishSquashConfirm(false);if(pendingConfirm){pendingConfirm(false);pendingConfirm=null;}clearTimeout(timer);watcher.dispose();configSave.dispose();subscription.dispose();});
 panel.webview.html=html(panelKey);
 }));
}
function html(panelKey=''){
 const nonce=randomBytes(16).toString('hex');
 return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'"><style>
 ${graphHighlightCss}
 body{padding:0;margin:0;color:var(--vscode-foreground);background:var(--vscode-editor-background);font-family:var(--vscode-font-family);font-size:13px;height:100vh;display:flex;flex-direction:column}
 header{display:flex;gap:6px;padding:6px 8px;border-bottom:1px solid var(--vscode-panel-border);align-items:center}header strong{font-weight:500}.history-tools{display:flex;align-items:center;gap:2px}.history-tools button{display:flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;background:transparent;color:var(--vscode-icon-foreground,var(--vscode-foreground));border-radius:4px}.history-tools button:hover{background:var(--vscode-toolbar-hoverBackground)}.history-tools button:focus-visible{outline:1px solid var(--vscode-focusBorder)}input{flex:1;min-width:80px;background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border,transparent);padding:3px 6px;height:24px;box-sizing:border-box}button{background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground);border:0;padding:4px 10px;cursor:pointer}button:hover{background:var(--vscode-button-secondaryHoverBackground)}#count{color:var(--vscode-descriptionForeground);font-size:12px}main{overflow:auto;flex:1;position:relative}#graphLayer{position:absolute;left:0;top:0;pointer-events:none;overflow:visible;z-index:0}td:first-child{box-sizing:content-box}th{z-index:2!important}table{border-collapse:collapse;width:100%;white-space:nowrap;table-layout:auto}th{position:sticky;top:0;background:var(--vscode-sideBar-background);text-align:left;z-index:1;font-weight:600;border-bottom:1px solid var(--vscode-panel-border)}th,td{padding:0 6px;height:22px;line-height:22px}th:first-child{padding-left:8px}td:first-child{padding:0;width:1px}td:nth-child(2){width:100%}tr.current .commit-description{font-weight:750}tr.current:not(.selected) .commit-description{color:var(--vscode-foreground)}td:nth-child(n+3){color:var(--vscode-descriptionForeground);font-size:12px}td:nth-child(n+5){font-family:var(--vscode-editor-font-family);font-size:11px}tbody tr:hover{background:var(--vscode-list-hoverBackground)}tbody tr.selected,tbody tr.selected:hover{background:var(--vscode-list-activeSelectionBackground);color:var(--vscode-list-activeSelectionForeground)}tr.selected td{color:inherit}tbody tr{user-select:none}tbody:not(:focus-within) tr.selected{background:var(--vscode-list-inactiveSelectionBackground,var(--vscode-list-activeSelectionBackground));color:var(--vscode-list-inactiveSelectionForeground,var(--vscode-foreground))}tbody.squash-mode tr.selected{background:transparent;color:var(--vscode-foreground)}tr:focus-visible{outline:1px solid var(--vscode-focusBorder);outline-offset:-1px}td:first-child svg{display:block}small.bookmark{display:inline-flex;align-items:center;gap:0;line-height:20px;height:20px;padding:0 6px 0 0;vertical-align:middle;border-radius:4px;background:var(--vscode-editorWidget-background);border:1px solid #656565;overflow:hidden;font-size:13px;box-sizing:border-box}small.bookmark .branch-icon{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;margin-right:6px;color:#1e1e1e;flex:none}small.bookmark .remote-name{font-style:italic;border-left:1px solid #656565;padding:0 6px;margin-left:6px;margin-right:-6px;height:20px;line-height:20px;color:var(--vscode-descriptionForeground)}small.bookmark.remote-only .branch-icon{background:transparent!important;color:var(--vscode-descriptionForeground);border-right:1px solid #656565;box-sizing:border-box}small.bookmark .remote-only{font-style:italic}small.bookmark svg{display:block;width:14px;height:14px;flex:none}small{display:inline-block;line-height:15px;font-size:11px;padding:0 5px;border-radius:3px;margin-right:5px;background:var(--vscode-editor-background);color:var(--vscode-foreground);border:1px solid var(--vscode-descriptionForeground);vertical-align:1px}small.working{border-color:#00a67a;color:var(--vscode-gitDecoration-addedResourceForeground)}#error{color:var(--vscode-errorForeground);padding:0 8px}

 
 tbody tr.abandon-preview,tbody tr.abandon-preview:hover,tbody tr.abandon-preview.selected{background:rgba(220,65,65,.13)}tbody tr.abandon-preview td:not(:first-child){color:var(--vscode-errorForeground,#f48771);text-decoration:line-through}tbody tr.abandon-preview small{color:inherit;text-decoration:line-through;opacity:.8}#abandonDialog{position:fixed;z-index:110;top:50%;left:50%;transform:translate(-50%,-50%);max-width:calc(100vw - 32px);width:310px;box-sizing:border-box;padding:14px;background:var(--vscode-editorWidget-background);color:var(--vscode-foreground);border:1px solid var(--vscode-widget-border,var(--vscode-panel-border));box-shadow:0 6px 22px #0007;border-radius:6px}#abandonDialog[hidden]{display:none}#abandonDialog strong{font-size:14px}#abandonDialog p{margin:8px 0;line-height:1.5}#abandonDialog .actions{display:flex;justify-content:flex-end;gap:8px;margin-top:12px}#confirmAbandon{background:var(--vscode-inputValidation-errorBorder,#be3535);color:white}#cancelAbandon:focus-visible,#confirmAbandon:focus-visible{outline:1px solid var(--vscode-focusBorder)}
 #squashBar{display:flex;align-items:center;gap:10px;padding:5px 8px;border-bottom:1px solid var(--vscode-panel-border);background:var(--vscode-editorWidget-background);font-size:12px}#squashBar[hidden]{display:none}#squashHint{color:var(--vscode-descriptionForeground);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1}#cancelSquash{flex:none;border-radius:3px}tbody.squash-mode tr{cursor:pointer}tbody.squash-mode tr.squash-source,tbody.squash-mode tr.squash-source.selected{background:var(--jj-graph-highlight);color:var(--vscode-foreground);cursor:default}tbody.squash-mode tr:not(.squash-source):not(.squash-disabled):hover{background:var(--vscode-list-hoverBackground)}tbody.squash-mode tr.squash-disabled{cursor:not-allowed;opacity:.55}tbody.squash-mode tr.squash-target{opacity:1;cursor:default}span.squash-role{font-size:11px;margin-left:8px;color:var(--vscode-textLink-foreground);white-space:nowrap}tr.squash-source span.squash-role{color:var(--jj-graph-highlight-label)}
 #squashDialog{position:fixed;z-index:110;top:50%;left:50%;transform:translate(-50%,-50%);width:380px;max-width:calc(100vw - 32px);box-sizing:border-box;padding:14px;background:var(--vscode-editorWidget-background);color:var(--vscode-foreground);border:1px solid var(--vscode-widget-border,var(--vscode-panel-border));box-shadow:0 6px 22px #0007;border-radius:6px}#squashDialog[hidden]{display:none}#squashDialog strong{font-size:14px;font-weight:500}.squash-flow{display:grid;grid-template-columns:40px minmax(0,1fr);gap:7px 10px;margin:14px 0}.squash-flow .flow-label{font-size:12px;color:var(--vscode-descriptionForeground);padding-top:2px}.squash-flow .flow-description{overflow-wrap:anywhere}.squash-flow code{font-size:11px;color:var(--vscode-descriptionForeground)}.squash-note{font-size:12px;color:var(--vscode-descriptionForeground);margin:0 0 14px}#squashDialog .actions{display:flex;justify-content:flex-end;gap:8px}#confirmSquash{background:var(--vscode-button-background);color:var(--vscode-button-foreground)}#confirmSquash:hover{background:var(--vscode-button-hoverBackground)}#squashDialog button{border-radius:3px}tbody.squash-mode tr.squash-target,tbody.squash-mode tr.squash-target.selected{background:rgba(55,148,255,.22);opacity:1}
 #settings{flex:none;display:flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;background:transparent;color:var(--vscode-icon-foreground,var(--vscode-foreground));border-radius:4px}#settings:hover{background:var(--vscode-toolbar-hoverBackground)}#settings:focus-visible{outline:1px solid var(--vscode-focusBorder)}
 ${settingsCss}
 #mergeBar{display:flex;align-items:center;gap:8px;padding:5px 8px;border-bottom:1px solid var(--vscode-panel-border);background:var(--vscode-editorWidget-background);font-size:12px}#mergeBar[hidden]{display:none}#mergeHint{flex:1;color:var(--vscode-descriptionForeground)}#confirmMerge{background:var(--vscode-button-background);color:var(--vscode-button-foreground)}#confirmMerge:disabled{opacity:.45;cursor:default}tbody.merge-mode tr{cursor:pointer}tbody.merge-mode tr.selected{background:transparent;color:var(--vscode-foreground)}tbody.merge-mode tr.merge-parent,tbody.merge-mode tr.merge-parent.selected{background:rgba(55,148,255,.16)}.merge-order{display:inline-block;color:var(--vscode-textLink-foreground);font-size:11px;margin-left:8px}
 tbody.drag-active tr.drag-source,tbody.drag-active tr.drag-source.selected,tbody.drag-active:not(:focus-within) tr.drag-source.selected{background:var(--jj-graph-highlight);color:var(--vscode-foreground)}tbody tr.drag-target,tbody tr.drag-target.selected{background:rgba(55,148,255,.22)}tbody.drag-active tr.drag-source td:first-child,tbody.squash-mode tr.squash-source td:first-child{position:relative}tbody.drag-active tr.drag-source td:first-child::before,tbody.squash-mode tr.squash-source td:first-child::before{content:"";position:absolute;left:2px;top:1px;bottom:1px;width:3px;border-radius:2px;background:var(--jj-graph-highlight-label);pointer-events:none}#dragHint{position:fixed;bottom:12px;left:50%;transform:translateX(-50%);z-index:108;max-width:calc(100% - 24px);box-sizing:border-box;display:flex;align-items:center;padding:6px 10px;border:1px solid var(--vscode-widget-border,var(--vscode-panel-border));border-radius:4px;background:var(--vscode-editorWidget-background);color:var(--vscode-foreground);font-size:12px;pointer-events:none;box-shadow:0 2px 8px #0004}tbody.drag-active,tbody.drag-active tr,tbody.drag-active td{cursor:grabbing!important}#dragHint[hidden]{display:none}
 .jj-add{color:var(--vscode-gitDecoration-addedResourceForeground,#73c991)}.jj-remove{color:var(--vscode-gitDecoration-deletedResourceForeground,#f48771)}
 tbody tr.details-open.selected,tbody:not(:focus-within) tr.details-open.selected{background:rgba(128,128,128,.25);color:var(--vscode-foreground)}tbody tr.details-open.selected:hover{background:rgba(128,128,128,.35)}.commit-detail td{height:auto;padding:0!important;white-space:normal;line-height:1.5;background:rgba(128,128,128,.10);border-top:0;border-bottom:1px solid rgba(128,128,128,.20)}.detail-panel{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);position:relative;min-height:120px;max-height:300px;overflow:auto;user-select:text}.detail-meta,.detail-files{padding:10px 16px;overflow-wrap:anywhere;min-width:0}.detail-files{border-left:1px solid rgba(128,128,128,.20);padding-right:30px}.detail-description{white-space:pre-wrap;margin-top:12px}.detail-file{display:block;text-align:left;background:transparent;padding:3px 0;color:var(--vscode-foreground);width:100%;overflow-wrap:anywhere} .commit-detail .detail-file:hover{background:var(--vscode-list-hoverBackground)}.detail-close{position:absolute;right:4px;top:3px;background:transparent;font-size:18px;line-height:18px}
 </style></head><body><header><div class="history-tools"><button id="undo" title="Undo" aria-label="Undo"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3 2 7l4 4 M2 7h7a4 4 0 0 1 4 4"/></svg></button><button id="redo" title="Redo" aria-label="Redo"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3 2 7l4 4 M2 7h7a4 4 0 0 1 4 4" transform="translate(16 0) scale(-1 1)"/></svg></button><button id="merge" title="Merge" aria-label="Merge"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 3v10 M12 3v2c0 4-8 2-8 6"/><circle cx="4" cy="2.5" r="1.5" fill="var(--vscode-editor-background)"/><circle cx="12" cy="2.5" r="1.5" fill="var(--vscode-editor-background)"/><circle cx="4" cy="13.5" r="1.5" fill="var(--vscode-editor-background)"/></svg></button><button id="fetch" title="Fetch…" aria-label="Fetch"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 11H3a2.5 2.5 0 0 1-.2-5 4 4 0 0 1 7.7-1A3 3 0 0 1 13 11h-1M8 7v7m-3-3 3 3 3-3"/></svg></button><button id="refresh" title="Refresh" aria-label="Refresh"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 6a5.3 5.3 0 1 0 .1 4 M13 2v4H9"/></svg></button></div><strong>JJ Graph Studio</strong><input id="rev" value="all()" aria-label="Revset"><span id="count"></span><button id="settings" title="JJ Config" aria-label="JJ Config"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 2h4l.6 3 2 .8 2.5-1.7 2.8 2.8-1.7 2.5.8 2L24 12l-3 .6-.8 2 1.7 2.5-2.8 2.8-2.5-1.7-2 .8-.6 3h-4l-.6-3-2-.8-2.5 1.7-2.8-2.8 1.7-2.5-.8-2L0 12l3-.6.8-2-1.7-2.5 2.8-2.8 2.5 1.7 2-.8z" transform="translate(2 2) scale(.8333)"/><circle cx="12" cy="12" r="3"/></svg></button></header><div id="squashBar" hidden><strong id="targetModeTitle">Squash into</strong><span id="squashHint" role="status"></span><button id="cancelSquash">Cancel</button></div><div id="mergeBar" hidden><strong>Merge</strong><span id="mergeHint" role="status"></span><button id="cancelMerge">Cancel</button><button id="confirmMerge">Merge</button></div><div id="dragHint" role="status" hidden></div><div id="error" role="alert"></div><main><table role="grid" aria-multiselectable="true"><thead><tr><th>Graph</th><th>Description</th><th>Author</th><th>Date</th><th>Change ID</th><th>Commit</th></tr></thead><tbody id="rows"></tbody></table><svg id="graphLayer" aria-hidden="true"></svg></main>${settingsMarkup}<section id="abandonDialog" role="alertdialog" aria-labelledby="abandonTitle" aria-describedby="abandonMessage" hidden><strong id="abandonTitle">Abandon changes?</strong><p id="abandonMessage"></p><div class="actions"><button id="cancelAbandon">Cancel</button><button id="confirmAbandon">Abandon</button></div></section><section id="squashDialog" role="dialog" aria-modal="true" aria-labelledby="squashTitle" hidden><strong id="squashTitle">Squash changes</strong><div class="squash-flow"><span class="flow-label">From</span><div><div class="flow-description" id="squashFromDescription"></div><code id="squashFromId"></code></div><span class="flow-label">Into</span><div><div class="flow-description" id="squashIntoDescription"></div><code id="squashIntoId"></code></div></div><p id="squashNote" class="squash-note">Merge changes and descriptions into the destination.</p><div class="actions"><button id="dismissSquash">Cancel</button><button id="confirmSquash">Squash</button></div></section><script nonce="${nonce}">
 const api=acquireVsCodeApi(),rows=document.getElementById('rows'),error=document.getElementById('error'),rev=document.getElementById('rev');
 const palette=['#0085d9','#d9008f','#00d90a','#d98500','#a300d9','#ff0000','#00d9cc','#e138e8','#85d900','#dc5b23','#6f24d6','#ffcc00'];
 const refresh=()=>api.postMessage({type:'refresh',revset:rev.value});
 document.getElementById('fetch').onclick=()=>{if(squash||mergeMode||previewIds.size||settingsUI.isOpen())return;api.postMessage({type:'fetch'});};
 document.getElementById('undo').onclick=()=>api.postMessage({type:'history',action:'undo'});document.getElementById('redo').onclick=()=>api.postMessage({type:'history',action:'redo'});document.getElementById('refresh').onclick=refresh;rev.onkeydown=e=>{if(e.key==='Enter')refresh()};
 function svg(tag,attrs){const el=document.createElementNS('http://www.w3.org/2000/svg',tag);for(const [k,v] of Object.entries(attrs))el.setAttribute(k,v);return el;}
 const laneWidth=14,laneInset=16,graphGutter=22;
 const graphPaths=(${graphPaths.toString()});
 const workingCopyColor=${JSON.stringify(workingCopyColor)};
 let graphRows=[],graphWidth=laneWidth+graphGutter,previewIds=new Set(),squash=null,selectedIds=new Set(),anchorId=null,focusId=null,mergeMode=null,dragState=null;
 const graphLayer=document.getElementById('graphLayer'),scrollArea=graphLayer.parentElement;
 function commitRows(){return [...rows.children].filter(tr=>tr.dataset.id);}
 let detailId=null,detailData=null,detailToken=0;
 function closeDetails(){detailId=null;detailData=null;detailToken++;rows.querySelector('.commit-detail')?.remove();for(const tr of commitRows())tr.classList.remove('details-open');drawGraph();}
 function showDetails(){
 rows.querySelector('.commit-detail')?.remove();for(const tr of commitRows())tr.classList.toggle('details-open',tr.dataset.id===detailId);
 if(!detailId)return;
 const row=commitRows().find(tr=>tr.dataset.id===detailId);if(!row){detailId=null;detailData=null;drawGraph();return;}
 const tr=document.createElement('tr');tr.className='commit-detail';const cell=tr.insertCell();cell.colSpan=6;
 const panel=document.createElement('div');panel.className='detail-panel';panel.style.marginLeft=graphWidth+'px';cell.append(panel);
 const close=document.createElement('button');close.className='detail-close';close.textContent='×';close.title='Close details';close.onclick=()=>closeDetails();panel.append(close);
 const left=document.createElement('div');left.className='detail-meta';panel.append(left);
 const right=document.createElement('div');right.className='detail-files';panel.append(right);
 const d=detailData;
 if(!d){left.textContent='Loading…';}
 else if(d.error){left.textContent=d.error;}
 else{
 function line(label,value){const line=document.createElement('div'),b=document.createElement('strong');b.textContent=label+': ';line.append(b,document.createTextNode(value||''));left.append(line);}
 line('Commit',d.id);line('Change',d.change);line('Parents',d.parents.join(' '));line('Author',d.author+' <'+d.email+'>');line('Author Date',d.date);line('Committer',d.committer);line('Committer Date',d.committerDate);
 const desc=document.createElement('div');desc.className='detail-description';desc.textContent=d.description;left.append(desc);
 const summary=document.createElement('div');summary.textContent=d.files.length+' files changed';right.append(summary);
 d.files.forEach((f,i)=>{const b=document.createElement('button');b.className='detail-file';b.title=f.after||f.before;b.append(document.createTextNode(f.status+'  '+(f.after||f.before)));if(Number.isFinite(f.added)){const add=document.createElement('span');add.className='jj-add';add.textContent='  +'+f.added;const del=document.createElement('span');del.className='jj-remove';del.textContent=' −'+f.removed;b.append(add,del);}b.onclick=()=>api.postMessage({type:'detailFile',id:detailId,index:i});right.append(b);});
 }
 row.after(tr);drawGraph();
 }
 function toggleDetails(id){
 if(detailId===id){closeDetails();return;}
 detailId=id;detailData=null;showDetails();api.postMessage({type:'commitDetails',id,token:++detailToken});
 }
 function drawGraph(){
 const data=graphRows,trs=commitRows();
 graphLayer.replaceChildren();
 if(!data.length||trs.length!==data.length){graphLayer.setAttribute('height','0');return;}
 const origin=scrollArea.getBoundingClientRect(),first=trs[0].cells[0].getBoundingClientRect();
 const top=first.top-origin.top+scrollArea.scrollTop;
 const left=first.left-origin.left+scrollArea.scrollLeft;
 const y=trs.map(tr=>{const rect=tr.getBoundingClientRect();return rect.top-origin.top+scrollArea.scrollTop-top+rect.height/2;});
 const last=trs[trs.length-1].getBoundingClientRect();
 const height=last.bottom-origin.top+scrollArea.scrollTop-top;
 const x=i=>i*laneWidth+laneInset;
 graphLayer.style.top=top+'px';graphLayer.style.left=left+'px';
 graphLayer.setAttribute('width',graphWidth);graphLayer.setAttribute('height',height);
 const paths=graphPaths(data,x,i=>y[i]);
 const pathColor=p=>p.workingCopy?workingCopyColor:palette[p.color%palette.length];
 const stroke=(p,color,w)=>svg('path',{d:p.d,stroke:color,'stroke-width':w,'stroke-linecap':'round','stroke-linejoin':'round',fill:'none'});
 // Straight tracks behind crossing curves; a thin theme-colored casing separates crossings.
 for(const p of paths.filter(p=>!p.curved))graphLayer.append(stroke(p,pathColor(p),2));
 for(const p of paths.filter(p=>p.curved)){graphLayer.append(stroke(p,'var(--vscode-editor-background)',4));graphLayer.append(stroke(p,pathColor(p),2));}
 for(let i=0;i<data.length;i++){
 const r=data[i],cx=x(r.lane),cy=y[i],color=previewIds.has(r.id)?'#f48771':palette[r.color%palette.length];
 if(r.hiddenParents)graphLayer.append(svg('path',{d:'M'+cx+' '+cy+' v9',stroke:r.current&&!previewIds.has(r.id)?workingCopyColor:color,'stroke-dasharray':'2 2',fill:'none'}));
 if(r.conflict){
 const d='M'+(cx-3.5)+' '+(cy-3.5)+' L'+(cx+3.5)+' '+(cy+3.5)+' M'+(cx+3.5)+' '+(cy-3.5)+' L'+(cx-3.5)+' '+(cy+3.5);
 graphLayer.append(svg('circle',{cx,cy,r:5,fill:'var(--vscode-editor-background)',stroke:'none'}));
 graphLayer.append(svg('path',{d,fill:'none',stroke:'var(--vscode-gitDecoration-conflictingResourceForeground,#f85149)','stroke-width':2,'stroke-linecap':'round'}));
 }else{
 const nodeColor=!previewIds.has(r.id)&&r.resolvedConflict?'#3fb950':color;
 if(r.current){
 graphLayer.append(svg('circle',{cx,cy,r:7,fill:'var(--vscode-editor-background)'}));
 const mark=svg('text',{x:cx,y:cy,'text-anchor':'middle','dominant-baseline':'central','font-size':15,'font-weight':800,fill:r.resolvedConflict||previewIds.has(r.id)?nodeColor:workingCopyColor});mark.textContent='@';graphLayer.append(mark);
 }else graphLayer.append(svg('circle',{cx,cy,r:3.5,fill:nodeColor,stroke:nodeColor,'stroke-width':2}));
 }
 }
 }
 function paintSelection(){
 const visible=new Set(graphRows.map(r=>r.id));
 selectedIds=new Set([...selectedIds].filter(id=>visible.has(id)));
 if(!visible.has(anchorId))anchorId=null;
 if(!visible.has(focusId))focusId=null;
 if(!focusId)focusId=selectedIds.values().next().value||graphRows[0]?.id||null;
 for(const tr of commitRows()){const selected=selectedIds.has(tr.dataset.id);tr.classList.toggle('selected',selected);tr.setAttribute('aria-selected',String(selected));tr.tabIndex=tr.dataset.id===focusId?0:-1;}
 updateNativeContext();
 document.getElementById('count').textContent=selectedIds.size>1?selectedIds.size+' selected':graphRows.length+' revisions';
 }
 function focusRow(id){const tr=commitRows().find(row=>row.dataset.id===id);if(tr){tr.focus({preventScroll:true});tr.scrollIntoView({block:'nearest'});}}
 function selectRow(id,event={}){
 const toggle=!!(event.ctrlKey||event.metaKey);
 if(event.shiftKey){
 const start=graphRows.findIndex(r=>r.id===(anchorId||focusId||id)),end=graphRows.findIndex(r=>r.id===id);
 if(start>=0&&end>=0){const range=graphRows.slice(Math.min(start,end),Math.max(start,end)+1).map(r=>r.id);selectedIds=new Set(toggle?[...selectedIds,...range]:range);}
 else{selectedIds=new Set([id]);anchorId=id;}
 if(!anchorId)anchorId=graphRows[start]?.id||id;
 }else if(toggle){if(selectedIds.has(id))selectedIds.delete(id);else selectedIds.add(id);anchorId=id;}
 else{selectedIds=new Set([id]);anchorId=id;}
 focusId=id;paintSelection();focusRow(id);
 }
 function openRowDiff(id){if(squash||mergeMode||previewIds.size)return;if(detailId)closeDetails();selectedIds=new Set([id]);anchorId=id;focusId=id;paintSelection();api.postMessage({type:'openDiff',id});}
 function clearSelection(){selectedIds.clear();anchorId=null;paintSelection();}
 const settingsUI=(${initSettings.toString()})(api,()=>!squash&&!mergeMode&&!previewIds.size);
 const observer=new ResizeObserver(drawGraph);observer.observe(rows);
 const panelKey=${JSON.stringify(panelKey)};
 function closeMenu(){}
 function updateNativeContext(){
 const blocked=previewIds.size||squash||mergeMode||settingsUI.isOpen()||dragState;
 for(const tr of commitRows()){
 const id=tr.dataset.id,ids=selectedIds.has(id)?[...selectedIds]:[id];
 const common={preventDefaultContextMenuItems:true,jjBigPanel:panelKey,jjBigClicked:id,jjBigIds:JSON.stringify(ids),jjBigSingle:ids.length===1,jjBigPair:ids.length===2,jjBigCanDuplicate:ids.length===1||(${connectedDag.toString()})(graphRows,ids)};
 tr.dataset.vscodeContext=JSON.stringify({...common,webviewSection:blocked?'jjBigBusy':'jjBigCommit'});
 for(const b of tr.querySelectorAll('[data-jj-bookmark]'))b.dataset.vscodeContext=JSON.stringify({...common,jjBigIds:JSON.stringify([id]),webviewSection:blocked?'jjBigBusy':'jjBigBookmark',jjBigBookmark:b.dataset.jjBookmark,jjBigRemote:!!b.dataset.jjRemote,jjBigRemoteName:b.dataset.jjRemote||''});
 }
 }
 function showMenu(event,r){
 // VS Code opens the native Webview context menu from a Window listener.
 // Never stop the event at a bookmark badge. Keep row selection unchanged
 // when right-clicking a local bookmark or its nested remote label.
 const bookmark=event.target?.closest?.('[data-jj-bookmark]');
 if(previewIds.size||squash||mergeMode||settingsUI.isOpen()){updateNativeContext();return;}
 if(!bookmark&&!selectedIds.has(r.id))selectRow(r.id);
 updateNativeContext();
 }
 document.addEventListener('contextmenu',updateNativeContext,true);
 document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!squash&&!mergeMode&&!previewIds.size&&document.activeElement?.closest('tbody')){e.preventDefault();clearSelection();}});
 const abandonDialog=document.getElementById('abandonDialog'),abandonMessage=document.getElementById('abandonMessage');
 function applyPreview(){let visible=0;for(const tr of commitRows()){const hit=previewIds.has(tr.dataset.id);tr.classList.toggle('abandon-preview',hit);if(hit)visible++;}drawGraph();return visible;}
 function clearPreview(){previewIds.clear();abandonDialog.hidden=true;applyPreview();}
 function answerAbandon(confirm){abandonDialog.hidden=true;api.postMessage({type:'abandonConfirm',confirm});if(!confirm)clearPreview();}
 document.getElementById('cancelAbandon').onclick=()=>answerAbandon(false);
 document.getElementById('confirmAbandon').onclick=()=>answerAbandon(true);
 document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!abandonDialog.hidden){e.preventDefault();answerAbandon(false);}});
 const squashBar=document.getElementById('squashBar'),squashHint=document.getElementById('squashHint'),cancelSquash=document.getElementById('cancelSquash');
 const squashDialog=document.getElementById('squashDialog'),dismissSquash=document.getElementById('dismissSquash'),confirmSquashButton=document.getElementById('confirmSquash');
 function answerSquash(confirm){if(squashDialog.hidden)return;squashDialog.hidden=true;api.postMessage({type:'squashConfirm',confirm});}
 dismissSquash.onclick=()=>answerSquash(false);
 confirmSquashButton.onclick=()=>answerSquash(true);
 document.addEventListener('keydown',e=>{if(squashDialog.hidden)return;if(e.key==='Escape'){e.preventDefault();answerSquash(false);}else if(e.key==='Tab'){e.preventDefault();(document.activeElement===dismissSquash?confirmSquashButton:dismissSquash).focus();}});
 function showSquashConfirm(m){
 const tree=m.action==='rebaseTree',rebase=tree||m.action==='rebase';
 if(tree&&squash&&Array.isArray(m.descendants)){squash.affected=m.descendants;paintSquash();}
 document.getElementById('squashTitle').textContent=tree?'Rebase with descendants':rebase?'Rebase changes':'Squash changes';document.getElementById('squashNote').textContent=tree?'Move this change and all its descendants onto the destination ('+(m.descendants?.length||1)+' changes total).':rebase?'Move the selected changes onto the destination.':'Merge changes and descriptions into the destination.';confirmSquashButton.textContent=rebase?'Rebase':'Squash';
 document.getElementById('squashFromDescription').textContent=m.sourceDescription||'(empty description)';
 document.getElementById('squashFromId').textContent=m.sourceLabel;
 document.getElementById('squashIntoDescription').textContent=m.targetDescription||'(empty description)';
 document.getElementById('squashIntoId').textContent=m.targetLabel;
 squashDialog.hidden=false;dismissSquash.focus();
 }
 function paintSquash(){
 rows.classList.toggle('squash-mode',!!squash);
 const sources=squash?graphRows.filter(r=>squash.ids.includes(r.id)):[];const source=sources[0];
 const affected=squash?new Set(squash.affected||squash.ids):new Set();
 squashBar.hidden=!squash;
 cancelSquash.disabled=!!squash?.waiting;
 if(squash){document.getElementById('targetModeTitle').textContent=squash.action==='rebaseTree'?'Rebase with descendants':squash.action==='rebase'?'Rebase onto':'Squash into';squashHint.textContent=squash.waiting?'Confirm the selected destination':'From '+(sources.length>1?sources.length+' changes':(source?.change||squash.id.slice(0,12))+(source?.description?' · '+source.description:''))+' — Select destination · Esc to cancel';}
 for(const tr of commitRows()){
 const r=graphRows.find(r=>r.id===tr.dataset.id);
 const isSource=affected.has(r?.id);
 const role=squash?.ids.includes(r?.id)?'Source':'';
 tr.classList.toggle('squash-source',isSource);tr.classList.toggle('squash-target',!!squash&&r?.id===squash.target);
 tr.classList.toggle('squash-disabled',!!squash&&((squash.action==='squash'&&/^0+$/.test(r?.id||''))||squash.waiting&&!isSource));
 tr.querySelector('.squash-role')?.remove();
 if(role){const label=document.createElement('span');label.className='squash-role';label.textContent=role;tr.cells[1].append(label);}
 }
 }
 function cancelSquashMode(){if(!squash||squash.waiting)return;squash=null;paintSquash();api.postMessage({type:'squashCancel'});}
 cancelSquash.onclick=cancelSquashMode;
 document.addEventListener('keydown',e=>{if(e.key==='Escape'&&squash&&!squash.waiting){e.preventDefault();cancelSquashMode();}});
 const mergeBar=document.getElementById('mergeBar'),mergeHint=document.getElementById('mergeHint'),mergeConfirm=document.getElementById('confirmMerge');
 function paintMerge(){
 mergeBar.hidden=!mergeMode;rows.classList.toggle('merge-mode',!!mergeMode);
 if(mergeMode){mergeHint.textContent=mergeMode.waiting?'Creating merge…':mergeMode.ids.length+' parents · Select in order · Esc to cancel';mergeConfirm.disabled=mergeMode.waiting||mergeMode.ids.length<2;document.getElementById('cancelMerge').disabled=mergeMode.waiting;}
 for(const tr of commitRows()){const index=mergeMode?mergeMode.ids.indexOf(tr.dataset.id):-1;tr.classList.toggle('merge-parent',index>=0);tr.querySelector('.merge-order')?.remove();if(index>=0){const label=document.createElement('span');label.className='merge-order';label.textContent='Parent '+(index+1);tr.cells[1].append(label);}}
 }
 function cancelMerge(){if(!mergeMode||mergeMode.waiting)return;mergeMode=null;paintMerge();}
 function toggleMerge(id){if(!mergeMode||mergeMode.waiting||/^0+$/.test(id))return;const i=mergeMode.ids.indexOf(id);if(i<0)mergeMode.ids.push(id);else mergeMode.ids.splice(i,1);paintMerge();}
 document.getElementById('merge').onclick=()=>{if(squash||previewIds.size||settingsUI.isOpen())return;if(mergeMode){cancelMerge();return;}closeMenu();mergeMode={ids:[],waiting:false};paintMerge();};
 document.getElementById('cancelMerge').onclick=cancelMerge;
 mergeConfirm.onclick=()=>{if(!mergeMode||mergeMode.waiting||mergeMode.ids.length<2)return;mergeMode.waiting=true;paintMerge();api.postMessage({type:'merge',ids:[...mergeMode.ids]});};
 document.addEventListener('keydown',e=>{if(e.key==='Escape'&&mergeMode){e.preventDefault();cancelMerge();}});
 const dragHint=document.getElementById('dragHint');
 let dragCandidate=null,suppressDragClickUntil=0,dragFrame=0;
 function visibleDescendants(id){
 const result=new Set([id]);let changed=true;
 while(changed){changed=false;for(const r of graphRows)if(!result.has(r.id)&&r.parents.some(p=>result.has(p))){result.add(r.id);changed=true;}}
 return result;
 }
 function dragAllowed(){return !squash&&!mergeMode&&!previewIds.size&&!settingsUI.isOpen()&&squashDialog.hidden&&abandonDialog.hidden;}
 function clearDrag(){
 const pointer=dragCandidate;dragCandidate=null;dragState=null;
 if(dragFrame){cancelAnimationFrame(dragFrame);dragFrame=0;}
 if(pointer?.element.hasPointerCapture?.(pointer.pointerId))pointer.element.releasePointerCapture(pointer.pointerId);
 dragHint.hidden=true;rows.classList.remove('drag-active');
 for(const tr of commitRows())tr.classList.remove('drag-source','drag-target');
 }
 function paintDrag(target){
 if(!dragState)return;
 for(const tr of commitRows()){tr.classList.toggle('drag-source',dragState.affected.has(tr.dataset.id));tr.classList.toggle('drag-target',target===tr.dataset.id);}
 }
 function canDragTo(id){return !!dragState&&!!id&&!dragState.affected.has(id)&&graphRows.some(r=>r.id===id);}
 function targetAt(x,y){
 const hit=document.elementFromPoint(x,y)?.closest('tr[data-id]');
 return hit&&rows.contains(hit)&&canDragTo(hit.dataset.id)?hit.dataset.id:null;
 }
 function moveDragTarget(){
 if(!dragState)return;
 const {x,y}=dragState;
 const rect=scrollArea.getBoundingClientRect();
 let delta=0;
 if(x>=rect.left&&x<=rect.right&&y>=rect.top&&y<=rect.bottom){
 if(y<rect.top+30)delta=-Math.ceil((rect.top+30-y)/3);
 else if(y>rect.bottom-30)delta=Math.ceil((y-rect.bottom+30)/3);
 }
 if(delta)scrollArea.scrollTop+=delta;
 paintDrag(targetAt(x,y));
 }
 function dragTick(){
 if(!dragState){dragFrame=0;return;}
 moveDragTarget();dragFrame=requestAnimationFrame(dragTick);
 }
 function bindDrag(tr,r){
 tr.draggable=false;
 tr.addEventListener('pointerdown',e=>{
 if(e.button!==0||e.isPrimary===false||e.ctrlKey||e.metaKey||e.shiftKey||e.altKey||!dragAllowed()||/^0+$/.test(r.id))return;
 clearDrag();
 dragCandidate={id:r.id,x:e.clientX,y:e.clientY,pointerId:e.pointerId,element:tr,ids:selectedIds.has(r.id)?[...selectedIds]:[r.id]};
 });
 }
 document.addEventListener('dragstart',e=>{if(rows.contains(e.target))e.preventDefault();},true);
 document.addEventListener('pointermove',e=>{
 const candidate=dragCandidate;if(!candidate||candidate.pointerId!==e.pointerId)return;
 if((e.buttons&1)===0||!dragAllowed()){clearDrag();return;}
 if(!dragState){
 if(Math.hypot(e.clientX-candidate.x,e.clientY-candidate.y)<6)return;
 const ids=candidate.ids;
 if(ids.some(id=>/^0+$/.test(id)||!graphRows.some(r=>r.id===id))){clearDrag();return;}
 if(!selectedIds.has(candidate.id)){selectedIds=new Set(ids);anchorId=candidate.id;focusId=candidate.id;paintSelection();}
 closeMenu();
 const affected=ids.length===1?visibleDescendants(ids[0]):new Set(ids);
 dragState={ids,affected,x:e.clientX,y:e.clientY};
 try{candidate.element.setPointerCapture(e.pointerId);}catch{}
 dragHint.textContent=ids.length===1?'Rebase this change and all descendants — Drop onto destination':'Rebase '+ids.length+' selected changes — Drop onto destination';
 dragHint.hidden=false;rows.classList.add('drag-active');dragFrame=requestAnimationFrame(dragTick);
 }
 e.preventDefault();dragState.x=e.clientX;dragState.y=e.clientY;moveDragTarget();
 },true);
 document.addEventListener('pointerup',e=>{
 if(!dragCandidate||dragCandidate.pointerId!==e.pointerId)return;
 if(!dragState){clearDrag();return;}
 e.preventDefault();e.stopPropagation();suppressDragClickUntil=Date.now()+350;
 const target=targetAt(e.clientX,e.clientY),ids=[...dragState.ids],affected=[...dragState.affected],action=ids.length===1?'rebaseTree':'rebase';clearDrag();
 if(!target||!dragAllowed())return;
 squash={id:ids[0],ids,affected,action,waiting:true,target};paintSquash();
 api.postMessage({type:'dragRebase',ids,target});
 },true);
 document.addEventListener('pointercancel',e=>{if(dragCandidate?.pointerId===e.pointerId){if(dragState)suppressDragClickUntil=Date.now()+350;clearDrag();}},true);
 document.addEventListener('lostpointercapture',e=>{if(dragCandidate?.pointerId===e.pointerId)clearDrag();},true);
 window.addEventListener('blur',()=>{if(dragCandidate)clearDrag();});
 document.addEventListener('click',e=>{if(Date.now()<suppressDragClickUntil&&rows.contains(e.target)){e.preventDefault();e.stopImmediatePropagation();}},true);
 document.addEventListener('keydown',e=>{if(e.key==='Escape'&&dragCandidate){if(dragState)suppressDragClickUntil=Date.now()+350;clearDrag();e.preventDefault();e.stopImmediatePropagation();}},true);
 function branchIcon(){
 const icon=svg('svg',{viewBox:'0 0 16 16','aria-hidden':'true'});
 icon.append(svg('path',{d:'M4 5.5V10.5 M4 9C4 6 12 9 12 5.5',fill:'none',stroke:'currentColor','stroke-width':1.5,'stroke-linecap':'round'}));
 for(const [cx,cy] of [[4,3.5],[4,12.5],[12,3.5]])icon.append(svg('circle',{cx,cy,r:2,fill:'none',stroke:'currentColor','stroke-width':1.4}));
 return icon;
 }
 window.addEventListener('message',({data:m})=>{if(m.type==='fetchBusy'){document.getElementById('fetch').disabled=!!m.busy;return;}if(m.type==='commitDetails'){if(m.id===detailId&&m.token===detailToken){detailData=m.details||{error:m.error};showDetails();}return;}if(m.type==='mergeClear'){mergeMode=null;paintMerge();return;}if(m.type==='squashStart'){if(detailId)closeDetails();closeMenu();squash={id:m.id,ids:m.ids||[m.id],action:m.action||'squash',waiting:false};paintSquash();return;}if(m.type==='squashConfirmShow'){showSquashConfirm(m);return;}if(m.type==='squashClear'){squashDialog.hidden=true;squash=null;paintSquash();return;}if(m.type==='squashRetry'){if(squash){squash.waiting=false;paintSquash();}return;}if(m.type==='abandonPreview'){previewIds=new Set(m.ids);const visible=applyPreview();abandonMessage.textContent='Abandon '+m.count+' changes, including all descendants?'+(m.count>visible?' '+(m.count-visible)+' not visible.':'')+' Uncommitted changes may be lost.';abandonDialog.hidden=false;document.getElementById('cancelAbandon').focus();return;}if(m.type==='abandonClear'){clearPreview();return;}if(m.type==='error'){error.textContent=m.message;return;}error.textContent='';if(m.type!=='rows')return;if(dragCandidate&&JSON.stringify(graphRows)===JSON.stringify(m.rows))return;clearDrag();const hadRowFocus=rows.contains(document.activeElement);rows.replaceChildren();graphRows=m.rows;if(mergeMode&&!mergeMode.waiting)mergeMode.ids=mergeMode.ids.filter(id=>graphRows.some(r=>r.id===id));document.getElementById('count').textContent=m.rows.length+' revisions';graphWidth=Math.max(1,...m.rows.map(r=>r.width))*laneWidth+graphGutter;for(const r of m.rows){const tr=document.createElement('tr');tr.dataset.id=r.id;tr.classList.toggle('current',!!r.current);if(r.conflict){tr.title='Unresolved conflicts';tr.setAttribute('aria-label',(r.description||r.change)+' — Unresolved conflicts');}tr.classList.toggle('abandon-preview',previewIds.has(r.id));const g=tr.insertCell();g.style.minWidth=graphWidth+'px';const d=tr.insertCell();if(r.current&&r.conflict){const b=document.createElement('small');b.className='working';b.textContent=r.current;d.append(b);}const locals=new Set((r.bookmarks||'').split(' ').filter(Boolean));const remotes=new Map();for(const ref of (r.remotes||'').split(' ').filter(Boolean)){const at=ref.lastIndexOf('@');if(at<1)continue;const name=ref.slice(0,at),remote=ref.slice(at+1);if(!remote||remote==='git')continue;if(!remotes.has(name))remotes.set(name,new Set());remotes.get(name).add(remote);}const appendBadge=(name,remoteNames,local)=>{const b=document.createElement('small');b.className=local?'bookmark':'bookmark remote-only';const chip=document.createElement('span');chip.className='branch-icon';chip.style.backgroundColor=palette[r.color%palette.length];chip.append(branchIcon());b.append(chip);const label=document.createElement('span');label.textContent=local?name:remoteNames[0]+'/'+name;if(!local)label.className='remote-only';b.append(label);for(const remote of (local?remoteNames:[])){const part=document.createElement('span');part.className='remote-name';part.textContent=remote;part.dataset.jjBookmark=name;part.dataset.jjRemote=remote;b.append(part);}b.dataset.jjBookmark=name;b.dataset.jjRemote=local?'':remoteNames[0];b.title=local?[name,...remoteNames.map(remote=>name+'@'+remote)].join(', '):remoteNames.map(remote=>name+'@'+remote).join(', ');d.append(b);};for(const name of locals)appendBadge(name,[...(remotes.get(name)||[])],true);for(const [name,names] of remotes)if(!locals.has(name))for(const remote of names)appendBadge(name,[remote],false);const description=document.createElement('span');description.className='commit-description';description.textContent=r.description||'';d.append(description);for(const v of [r.author,r.date,r.change,r.id.slice(0,12)])tr.insertCell().textContent=v;tr.tabIndex=-1;bindDrag(tr,r);tr.onclick=e=>{if(mergeMode){toggleMerge(r.id);return;}if(squash){if(squash.waiting||squash.ids.includes(r.id)||(squash.action!=='rebase'&&/^0+$/.test(r.id)))return;squash.waiting=true;squash.target=r.id;paintSquash();api.postMessage({type:'squashTarget',id:r.id});return;}if(previewIds.size)return;selectRow(r.id,e);if(!e.ctrlKey&&!e.metaKey&&!e.shiftKey)toggleDetails(r.id);else if(detailId)closeDetails();};tr.ondblclick=e=>{if(!e.ctrlKey&&!e.metaKey&&!e.shiftKey&&!squash&&!mergeMode&&!previewIds.size)openRowDiff(r.id);};tr.oncontextmenu=e=>showMenu(e,r);tr.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();if(squash||mergeMode)tr.click();else if(!previewIds.size&&selectedIds.size<=1)openRowDiff(r.id);return;}if(!squash&&!mergeMode&&!previewIds.size&&['ArrowUp','ArrowDown'].includes(e.key)){e.preventDefault();const i=graphRows.findIndex(item=>item.id===r.id);const next=graphRows[i+(e.key==='ArrowUp'?-1:1)];if(next){if((e.ctrlKey||e.metaKey)&&!e.shiftKey){focusId=next.id;paintSelection();focusRow(next.id);}else selectRow(next.id,e);}return;}if(!squash&&!mergeMode&&!previewIds.size&&e.key===' '){e.preventDefault();selectRow(r.id,{ctrlKey:true});return;}if(e.key==='ContextMenu'||(e.shiftKey&&e.key==='F10')){const rect=tr.getBoundingClientRect();showMenu({preventDefault:()=>e.preventDefault(),stopPropagation:()=>e.stopPropagation(),clientX:rect.left+20,clientY:rect.bottom},r);}};rows.append(tr);}paintSelection();paintSquash();paintMerge();if(detailId)showDetails();else drawGraph();if(hadRowFocus&&focusId)focusRow(focusId);});refresh();
 </script></body></html>`;
}
module.exports={activate};
