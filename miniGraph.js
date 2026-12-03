const vscode=require('vscode');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const {randomBytes}=require('node:crypto');
const {lanes,graphPaths,workingCopyColor,graphHighlightCss,fileHistoryCss}=require('./graph');
const {repository}=require('./repository');
const {runAction,runBatch,writeWithImmutable,connectedDag}=require('./actions');
const {openCommitDiff,safePath}=require('./diff');
const path=require('node:path');
const history=require('./history');
const {fetchBranches}=require('./fetch');
const run=promisify(execFile);
const viewId='jjGraphStudio.miniGraph';
const palette=['#0085d9','#d9008f','#00d90a','#d98500','#a300d9','#ff0000','#00d9cc','#e138e8','#85d900','#dc5b23','#6f24d6','#ffcc00'];
const template='commit_id ++ "\\x1f" ++ parents.map(|p| p.commit_id()).join(" ") ++ "\\x1f" ++ if(current_working_copy, "@", "") ++ "\\x1f" ++ if(conflict, "1", "0") ++ "\\x1f" ++ if(parents.any(|p| p.conflict()), "1", "0") ++ "\\x1f" ++ local_bookmarks.map(|b| b.name()).join(" ") ++ "\\x1f" ++ remote_bookmarks.map(|b| b.name() ++ "@" ++ b.remote()).join(" ") ++ "\\x1f" ++ description.first_line() ++ "\\x1e"';
function parseRows(raw){
 return raw.split('\x1e').filter(Boolean).map(line=>{
 const [id,parents,current,conflict,parentConflict,bookmarks,remotes,...description]=line.split('\x1f');
 return {id,parents:(parents||'').split(' ').filter(Boolean),current:current==='@',conflict:conflict==='1',resolvedConflict:conflict==='0'&&parentConflict==='1',bookmarks:(bookmarks||'').split(' ').filter(Boolean),remotes:(remotes||'').split(' ').filter(v=>v&&!v.endsWith('@git')),description:description.join('\x1f')};
 }).filter(r=>/^[0-9a-f]+$/.test(r.id));
}
const nativeActions={"openDiff":{"type":"openDiff","action":null,"scope":"single","enable":""},"compare":{"type":"batch","action":"compare","scope":"multi","enable":"jjMiniPair"},"describe":{"type":"action","action":"describe","scope":"single","enable":"jjMiniMutableSelection"},"edit":{"type":"action","action":"edit","scope":"single","enable":"jjMiniMutableSelection"},"child":{"type":"action","action":"child","scope":"single","enable":"jjMiniMutableSelection"},"before":{"type":"action","action":"before","scope":"single","enable":"jjMiniMutableSelection"},"after":{"type":"action","action":"after","scope":"single","enable":"jjMiniMutableSelection"},"squash":{"type":"batch","action":"squash","scope":"both","enable":"jjMiniMutableSelection"},"duplicate":{"type":"batch","action":"duplicate","scope":"both","enable":"jjMiniMutableSelection"},"rebase":{"type":"batch","action":"rebase","scope":"both","enable":"jjMiniMutableSelection"},"copy":{"type":"action","action":"copy","scope":"single","enable":"jjMiniMutableSelection"},"copyMany":{"type":"batch","action":"copy","scope":"multi","enable":""},"bookmark":{"type":"action","action":"bookmark","scope":"single","enable":"jjMiniMutableSelection"},"abandon":{"type":"batch","action":"abandon","scope":"both","enable":"jjMiniMutableSelection"}};
function registerMiniGraph(context,openDescribe,onChanged=()=>{}){
 let view=null,ready=false,disposed=false,busy=false,queued=false,generation=0,timer,last='',lastQuery=null,preferred=null,model=null,operating=false,pendingTarget=null,historyMode=null;
 const refresh=async()=>{
 if(disposed||!view?.visible||!ready)return;
 if(operating||busy){queued=true;return;}
 busy=true;queued=false;const revision=generation;
 const active=view;
 try{
 const folders=(vscode.workspace.workspaceFolders||[]).filter(f=>f.uri.scheme==='file'||f.uri.scheme==='vscode-remote');
 const activeFolder=vscode.window.activeTextEditor&&vscode.workspace.getWorkspaceFolder(vscode.window.activeTextEditor.document.uri);
 if(activeFolder)preferred=activeFolder.uri.toString();
 const ordered=[...folders].sort((a,b)=>Number(b.uri.toString()===preferred)-Number(a.uri.toString()===preferred));
 let result=null,problem='';
 if(!vscode.workspace.isTrusted)problem='Trust this workspace to view JJ history.';
 else if(historyMode){
 const mode=historyMode,jj=history.jjAt(mode.root);
 try{
 if(mode.kind==='file'){
 const raw=await jj(['log','--no-graph','-r',history.revset,'-n',String(mode.limit),'-T',template]);
 const rows=lanes(parseRows(raw));
 const hits=await history.fileHistoryIds(jj,mode.path),hitSet=new Set(hits);
 result={type:'rows',folder:mode.folder,rows:rows.map(r=>({...r,historyHit:hitSet.has(r.id)})),history:{kind:'file',path:mode.path,total:Math.min(hits.length,10000),capped:hits.length>10000,limit:mode.limit,shown:rows.filter(r=>hitSet.has(r.id)).length}};
 }else{
 const rows=lanes(await history.evolutionRows(jj,mode.id));
 result={type:'rows',folder:mode.folder,rows,history:{kind:'evolution',path:mode.path||'',id:mode.id,shown:rows.length,total:rows.length,canBack:!!mode.back}};
 }
 }catch(e){result={type:'rows',folder:mode.folder,rows:[],history:{kind:mode.kind,path:mode.path||'',id:mode.id,shown:0,total:0,canBack:!!mode.back,error:String(e.stderr||e.message||e)}};}
 }
 else{
 for(const folder of ordered){
 try{
 const raw=(await run('jj',['--no-pager','--color=never','log','--no-graph','-r','all() | ::remote_bookmarks()','-n','80','-T',template],{cwd:folder.uri.fsPath,maxBuffer:4*1024*1024,timeout:15000})).stdout;
 const key=folder.uri.toString();
 // The expensive lane layout is deterministic for a given raw log.
 if(lastQuery?.folder===key&&lastQuery.raw===raw)result=lastQuery.result;
 else{result={type:'rows',rows:lanes(parseRows(raw)),folder:key};lastQuery={folder:key,raw,result};}
 break;
 }catch(e){const msg=String(e.stderr||e.message||e);if(e.code==='ENOENT'){problem='JJ executable not found.';break;}if(!/no jj repo|no repository|not a jj repo|no jujutsu repo|there is no jj repo/i.test(msg))problem=msg.trim();}
 }
 }
 if(!result)result={type:'empty',message:problem||(ordered.length?'No Jujutsu repository found.':'Open a Jujutsu workspace.')};
 if(view===active&&ready&&active.visible&&!disposed&&!operating&&revision===generation){
 const key=JSON.stringify(result);
 if(key!==last){const ok=await active.webview.postMessage(result);if(ok&&view===active){last=key;model=result;}}
 }
 }finally{busy=false;if(queued&&!operating&&!disposed){queued=false;void refresh();}}
 };
 const send=m=>view?.webview.postMessage(m);
 async function beginHistory(kind,arg,id){
 if(!vscode.workspace.isTrusted||operating)return;
 try{
 const uri=arg?.resourceUri||arg;
 const cwd=kind==='file'?uri?.fsPath:arg;
 if(typeof cwd!=='string')return;
 const actual=kind==='file'?vscode.Uri.file(cwd):vscode.Uri.file(cwd);
 const folder=vscode.workspace.getWorkspaceFolder(actual);
 if(!folder)throw Error('Open a JJ workspace first.');
 const root=await repository.root(kind==='file'?folder.uri.fsPath:cwd,true);
 const p=kind==='file'?path.relative(root,cwd).split(path.sep).join('/'):historyMode?.root===root?historyMode.path:undefined;
 if(kind==='file')safePath(root,p);
 if(kind==='evolution')await history.revisionInfo(history.jjAt(root),id);
 historyMode=kind==='file'?{kind,root,folder:folder.uri.toString(),path:p,limit:500}:{kind,root,folder:folder.uri.toString(),id,path:p,back:historyMode?.kind==='file'&&historyMode.root===root?historyMode:null};
 generation++;last='';lastQuery=null;
 await vscode.commands.executeCommand(viewId+'.focus');
 void refresh();
 }catch(e){vscode.window.showErrorMessage('JJ History: '+String(e.stderr||e.message||e));}
 }
 context.subscriptions.push(vscode.commands.registerCommand('jjGraphStudio.history.file',arg=>beginHistory('file',arg)),vscode.commands.registerCommand('jjGraphStudio.history.evolution',(cwd,id)=>beginHistory('evolution',cwd,id)));
 function finishTarget(value){if(pendingTarget){const p=pendingTarget;pendingTarget=null;p.resolve(value);}}
 async function handle(v,m){
 if(view!==v||disposed||!m||typeof m!=='object')return;
 if(m.type==='ready'){ready=true;last='';start();return;}
 if(m.type==='cancel'){finishTarget(null);return;}
 if(m.type==='target'){
 if(!pendingTarget)return;
 const r=pendingTarget.rows.get(m.id);
 if(!r||pendingTarget.ids.includes(r.id)||(pendingTarget.action==='squash'&&/^0+$/.test(r.id)))return;
 finishTarget({rev:r.id,label:r.id.slice(0,12),relation:'Destination'});return;
 }
 if(m.type==='refresh'){last='';void refresh();return;}
 if(historyMode){
 if(operating||!vscode.workspace.isTrusted)return;
 const mode=historyMode;
 if(m.type==='historyExit'){historyMode=mode.back||null;generation++;last='';lastQuery=null;void refresh();return;}
 if(m.type==='historyMore'&&mode.kind==='file'){mode.limit=Math.min(5000,mode.limit+500);generation++;last='';void refresh();return;}
 if(model?.type!=='rows'||model.folder!==mode.folder||model.history?.kind!==mode.kind)return;
 const r=model.rows.find(r=>r.id===m.ids?.[0]);if(!r)return;
 if(m.type==='historyEvolution'&&mode.kind==='file'){await beginHistory('evolution',mode.root,r.id);return;}
 operating=true;
 try{
 if(mode.kind==='file'&&m.type==='historyDiff'&&r.historyHit)await history.openHistoryFile(mode.root,r.id,mode.path);
 else if(mode.kind==='evolution'){
 if(m.type==='historySplit'&&r.id!==mode.id){
 if(await history.splitSnapshot(mode.root,mode.id,r.id,onChanged)){historyMode=mode.back||null;generation++;lastQuery=null;}
 }else if(m.type==='historyCompare'&&r.id!==mode.id)await history.openEvolutionDiff(mode.root,r.id,mode.id,mode.path);
 else if(m.type==='historyDiff'){
 if(!r.parents.length){vscode.window.showInformationMessage('No recorded predecessor for this version.');return;}
 let from=r.parents[0];
 if(r.parents.length>1){const picked=await vscode.window.showQuickPick(r.parents.map(id=>({label:id.slice(0,12),id})),{title:'Select predecessor to compare'});if(!picked)return;from=picked.id;}
 await history.openEvolutionDiff(mode.root,from,r.id,mode.path);
 }
 }
 }catch(e){vscode.window.showErrorMessage('JJ History: '+String(e.stderr||e.message||e));}
 finally{operating=false;last='';send({type:'done'});void refresh();}
 return;
 }
 if(operating||!model||model.type!=='rows'||m.folder!==model.folder||!vscode.workspace.isTrusted){send({type:'done'});return;}
 const folder=(vscode.workspace.workspaceFolders||[]).find(f=>f.uri.toString()===model.folder);
 if(!folder){send({type:'done'});return;}
 const cwd=folder.uri.fsPath,rows=new Map(model.rows.map(r=>[r.id,r]));
 const ids=Array.isArray(m.ids)?m.ids:[],action=m.action;
 if(ids.length>80||new Set(ids).size!==ids.length||ids.some(id=>!rows.has(id))){send({type:'done'});return;}
 const jj=async args=>(await run('jj',['--no-pager','--color=never',...args],{cwd,maxBuffer:16*1024*1024})).stdout;
 const alive=()=>!disposed&&view===v;
 const confirmTarget=async d=>{
 const rebase=d.action==='rebase'||d.action==='rebaseTree',button=rebase?'Rebase':'Squash';
 const desc=s=>String(s||'(empty description)').slice(0,400);
 send({type:'highlight',ids:d.descendants||d.sources||[d.source],target:d.target});
 const detail='From: '+desc(d.sourceDescription)+'\nInto: '+desc(d.targetDescription)+'\n\n'+(d.action==='rebaseTree'?'Move this change and all descendants ('+d.descendants.length+' changes total).':rebase?'Move selected changes onto the destination.':'Merge changes and descriptions into the destination.');
 return await vscode.window.showInformationMessage(button+' changes?',{modal:true,detail},button)===button&&alive();
 };
 const confirmAbandon=async entries=>{
 send({type:'highlight',ids:entries.map(e=>e.id),abandon:true});
 return await vscode.window.showWarningMessage('Abandon '+entries.length+' changes?',{modal:true,detail:'Includes all descendants, including changes outside this view. Uncommitted changes may be lost.'},'Abandon')==='Abandon'&&alive();
 };
 const pickTarget=(source,kind)=>new Promise(resolve=>{
 if(!alive()||!v.visible){resolve(null);return;}
 pendingTarget={ids:source,action:kind,rows,resolve};send({type:'pickTarget',ids:source,action:kind});
 });
 operating=true;let release;
 try{
 const mutating=m.type==='history'||m.type==='dragRebase'||(m.type==='action'&&!['describe','copy'].includes(action))||(m.type==='batch'&&!['compare','copy'].includes(action));
 if(mutating)release=await repository.acquire(cwd);
 let changed=false;
 if(m.type==='fetch'){changed=await fetchBranches(cwd,{alive});}
 else if(m.type==='history'&&['undo','redo'].includes(action)){changed=(await writeWithImmutable(jj,[action]))!==null;}
 else if(m.type==='openDiff'&&ids.length===1)await openCommitDiff(cwd,ids[0]);
 else if(m.type==='action'&&ids.length===1&&!/^0+$/.test(ids[0])&&['describe','copy','edit','child','before','after','duplicate','bookmark','abandon','squash'].includes(action)){
 if(action==='describe'){
 await openDescribe(jj,ids[0],cwd,async write=>{
 if(operating)throw Error('Another JJ operation is running. Save again when it finishes.');
 operating=true;try{await repository.withWrite(cwd,write);onChanged(cwd,refresh);}finally{operating=false;last='';void refresh();}
 });
 }else changed=await runAction(jj,ids[0],action,confirmAbandon,id=>pickTarget([id],'squash'),confirmTarget);
 }else if(m.type==='batch'&&ids.length&&['duplicate','squash','rebase','abandon','merge','compare','copy'].includes(action)){
 if(action==='compare'&&ids.length===2){const order=[...rows.keys()].filter(id=>ids.includes(id));await openCommitDiff(cwd,order[0],order[1]);}
 else if(action==='copy'){const values=[];for(const id of rows.keys())if(ids.includes(id))values.push((await jj(['log','--no-graph','-r',id,'-T','change_id'])).trim());await vscode.env.clipboard.writeText(values.join('\n'));}
 else if(action!=='compare'){
 if(action==='merge'){
 const choice=await vscode.window.showInformationMessage('Create merge change?',{modal:true,detail:'Merge '+ids.length+' selected parents in selection order.'},'Merge');
 if(choice!=='Merge'||!alive())return;
 }
 changed=await runBatch(jj,ids,action,{confirmAbandon,pickTarget,confirmTarget});
 }
 }else if(m.type==='dragRebase'&&ids.length&&rows.has(m.target)&&!ids.includes(m.target)){
 const target=rows.get(m.target);changed=await runBatch(jj,ids,ids.length===1?'rebaseTree':'rebase',{confirmAbandon,confirmTarget,pickTarget:async()=>({rev:target.id,label:target.id.slice(0,12),relation:'Drop target'})});
 }
 if(changed){release?.();release=null;onChanged(cwd,refresh);}
 }catch(e){vscode.window.showErrorMessage('JJ History: '+String(e.stderr||e.message||e));}
 finally{release?.();finishTarget(null);operating=false;last='';if(alive())send({type:'done'});void refresh();}
 }
 for(const [name,type,section] of [['fileDiff','historyDiff','jjMiniFileHistory'],['fileEvolution','historyEvolution','jjMiniFileHistory'],['evolutionDiff','historyDiff','jjMiniEvolution'],['evolutionCompare','historyCompare','jjMiniEvolution'],['evolutionSplit','historySplit','jjMiniEvolution']]){
 context.subscriptions.push(vscode.commands.registerCommand('jjGraphStudio.mini.'+name,ctx=>{
 if(!view?.visible||!ready||operating||ctx?.webview!==viewId||ctx.webviewSection!==section||ctx.jjMiniFolder!==model?.folder)return;
 return handle(view,{type,ids:[ctx.jjMiniClicked],folder:model.folder});
 }));
 }
 context.subscriptions.push(vscode.commands.registerCommand('jjGraphStudio.mini.evolution',ctx=>{
 if(!view?.visible||!ready||operating||historyMode||ctx?.webview!==viewId||ctx.webviewSection!=='jjMiniCommit'||ctx.jjMiniFolder!==model?.folder||!model.rows.some(r=>r.id===ctx.jjMiniClicked))return;
 const folder=vscode.workspace.workspaceFolders?.find(f=>f.uri.toString()===model.folder);
 if(folder)return beginHistory('evolution',folder.uri.fsPath,ctx.jjMiniClicked);
 }));
 for(const [name,spec] of Object.entries(nativeActions)){
 context.subscriptions.push(vscode.commands.registerCommand('jjGraphStudio.mini.'+name,async ctx=>{
 if(historyMode||!view?.visible||!ready||operating||!model||model.type!=='rows'||!ctx||ctx.webview!==viewId||ctx.webviewSection!=='jjMiniCommit'||ctx.jjMiniFolder!==model.folder||typeof ctx.jjMiniIds!=='string')return;
 let ids;try{ids=JSON.parse(ctx.jjMiniIds);}catch{return;}
 if(!Array.isArray(ids)||!ids.length||ids.length>80||new Set(ids).size!==ids.length||!ids.includes(ctx.jjMiniClicked)||ids.some(id=>typeof id!=='string'||!model.rows.some(r=>r.id===id)))return;
 if((spec.scope==='single'&&ids.length!==1)||(spec.scope==='multi'&&ids.length<2)||(name==='compare'&&ids.length!==2)||(spec.enable==='jjMiniMutableSelection'&&ids.some(id=>/^0+$/.test(id))))return;
 const type=ids.length===1&&['squash','duplicate','abandon'].includes(name)?'action':spec.type;
 send({type:'nativeStart',ids});
 await handle(view,{type,action:spec.action,ids,folder:model.folder});
 }));
 }
 for(const action of ['undo','redo','merge','fetch','refresh'])context.subscriptions.push(vscode.commands.registerCommand('jjGraphStudio.mini.title.'+action,()=>{if(view?.visible&&ready&&(!historyMode||action==='refresh'))send({type:'titleAction',action});}));
 const stop=()=>{clearInterval(timer);timer=undefined;};
 const start=()=>{stop();if(view?.visible){void refresh();timer=setInterval(()=>{if(!busy)void refresh();},3000);}};
 const provider={resolveWebviewView(v){
 stop();view=v;ready=false;last='';
 v.webview.options={enableScripts:true,localResourceRoots:[]};
 const subscriptions=[
 v.webview.onDidReceiveMessage(m=>void handle(v,m)),
 v.onDidChangeVisibility(()=>{if(view===v){if(v.visible){last='';start();}else{stop();finishTarget(null);}}}),
 v.onDidDispose(()=>{if(view===v){stop();finishTarget(null);view=null;ready=false;last='';lastQuery=null;model=null;}for(const s of subscriptions)s.dispose();})
 ];
 v.webview.html=miniHtml(randomBytes(16).toString('hex'));
 }};
 context.subscriptions.push(vscode.window.registerWebviewViewProvider(viewId,provider,{webviewOptions:{retainContextWhenHidden:true}}),
 vscode.workspace.onDidChangeWorkspaceFolders(()=>void refresh()),
 vscode.window.onDidChangeActiveTextEditor(()=>void refresh()),
 vscode.workspace.onDidGrantWorkspaceTrust(()=>void refresh()),
 {dispose(){disposed=true;stop();finishTarget(null);view=null;}});
 return ()=>{generation++;void refresh();};
}
function client(graphPaths,workingCopyColor){
 const api=acquireVsCodeApi(),list=document.getElementById('list'),layer=document.getElementById('graph'),canvas=document.getElementById('canvas'),message=document.getElementById('message');
 const palette=['#0085d9','#d9008f','#00d90a','#d98500','#a300d9','#ff0000','#00d9cc','#e138e8','#85d900','#dc5b23','#6f24d6','#ffcc00'];
 const rowHeight=22,laneWidth=14,laneInset=18,graphGutter=22;
 let folder=null,dataRows=[],selected=new Set(),anchor=null,pick=null,working=false,highlight=null,drag=null,ignoreClick=0,merge=false,historyState=null,historyKey='';
 const bar=document.getElementById('mode');
 function svg(tag,attrs){const el=document.createElementNS('http://www.w3.org/2000/svg',tag);for(const [k,v] of Object.entries(attrs))el.setAttribute(k,v);return el;}
 function render(data){
 dataRows=data;selected=new Set([...selected].filter(id=>data.some(r=>r.id===id)));list.replaceChildren();layer.replaceChildren();
 const width=Math.max(1,...data.map(r=>r.width))*laneWidth+graphGutter;
 const x=i=>i*laneWidth+laneInset,y=i=>i*rowHeight+rowHeight/2;
 canvas.style.setProperty('--graph-width',width+'px');
 layer.setAttribute('width',width);layer.setAttribute('height',data.length*rowHeight);
 const paths=graphPaths(data,x,y);
 const color=i=>palette[i%palette.length];
 const pathColor=p=>p.workingCopy?workingCopyColor:color(p.color);
 const stroke=(p,c,w)=>svg('path',{d:p.d,stroke:c,'stroke-width':w,'stroke-linecap':'round','stroke-linejoin':'round',fill:'none'});
 for(const p of paths.filter(p=>!p.curved))layer.append(stroke(p,pathColor(p),2));
 for(const p of paths.filter(p=>p.curved)){layer.append(stroke(p,'var(--vscode-sideBar-background)',4));layer.append(stroke(p,pathColor(p),2));}
 data.forEach((r,i)=>{
 const cx=x(r.lane),cy=y(i),c=color(r.color);
 if(r.hiddenParents)layer.append(svg('path',{d:'M'+cx+' '+cy+' v9',stroke:r.current?workingCopyColor:c,'stroke-dasharray':'2 2',fill:'none'}));
 if(r.conflict){
 layer.append(svg('circle',{cx,cy,r:5,fill:'var(--vscode-sideBar-background)'}));
 layer.append(svg('path',{d:'M'+(cx-3.5)+' '+(cy-3.5)+' l7 7 M'+(cx+3.5)+' '+(cy-3.5)+' l-7 7',fill:'none',stroke:'var(--vscode-gitDecoration-conflictingResourceForeground,#f85149)','stroke-width':2,'stroke-linecap':'round'}));
 }else{
 const node=r.resolvedConflict?'#3fb950':c;
 if(r.current){
 layer.append(svg('circle',{cx,cy,r:7,fill:'var(--vscode-sideBar-background)'}));
 const mark=svg('text',{x:cx,y:cy,'text-anchor':'middle','dominant-baseline':'central','font-size':15,'font-weight':800,fill:r.resolvedConflict?node:workingCopyColor});mark.textContent='@';layer.append(mark);
 }else layer.append(svg('circle',{cx,cy,r:3.5,fill:node,stroke:node,'stroke-width':2}));
 }
 const row=document.createElement('div');row.className='row'+(r.current?' current':'');row.setAttribute('role','listitem');
 row.dataset.id=r.id;row.classList.toggle('history-miss',historyState?.kind==='file'&&!r.historyHit);row.classList.toggle('history-hit',!!r.historyHit);row.tabIndex=0;const desc=document.createElement('span');desc.className='description';desc.textContent=(r.current&&r.conflict?'@ ':'')+(r.description||'');row.append(desc);
 const refs=document.createElement('span');refs.className='refs';const locals=new Set(r.bookmarks||[]);const remoteRefs=new Map();for(const ref of r.remotes||[]){const at=ref.lastIndexOf('@');if(at<1)continue;const name=ref.slice(0,at),remote=ref.slice(at+1);if(!remoteRefs.has(name))remoteRefs.set(name,[]);remoteRefs.get(name).push(remote);}
 const badge=(name,remotes,local)=>{const b=document.createElement('span');b.className='ref'+(local?'':' remote');if(local)b.style.setProperty('--ref-color',c);const icon=svg('svg',{viewBox:'0 0 16 16',width:12,height:12,fill:'none',stroke:'currentColor','stroke-width':1.4,'aria-hidden':'true'});icon.append(svg('path',{d:'M4 5v6 M12 5v1c0 3-8 2-8 5'}));for(const [cx,cy] of [[4,3.5],[4,12.5],[12,3.5]])icon.append(svg('circle',{cx,cy,r:1.6}));b.append(icon);const text=document.createElement('span');text.textContent=local?name:remotes[0]+'/'+name;b.append(text);b.title=local?[name,...remotes.map(r=>name+'@'+r)].join(', '):remotes[0]+'/'+name;refs.append(b);};for(const name of locals)badge(name,remoteRefs.get(name)||[],true);for(const [name,remotes] of remoteRefs)if(!locals.has(name))for(const remote of remotes)badge(name,[remote],false);row.append(refs);
 if(!historyState&&!/^0+$/.test(r.id)){
 const btn=document.createElement('button');btn.className='row-diff';btn.title='Open Changes';btn.setAttribute('aria-label','Open Changes');
 const icon=svg('svg',{viewBox:'0 0 16 16',width:16,height:16,fill:'none',stroke:'currentColor','stroke-width':1.2,'stroke-linejoin':'round','stroke-linecap':'round','aria-hidden':'true'});
 icon.append(svg('path',{d:'M3 1.5h6l4 4v9H3z M9 1.5v4h4 M6 8h4 M6 11h4'}));btn.append(icon);
 btn.addEventListener('pointerdown',e=>e.stopPropagation());
 btn.addEventListener('click',e=>{e.stopPropagation();if(!working&&!pick&&!merge&&!drag?.affected)send('openDiff',null,[r.id]);});
 btn.addEventListener('dblclick',e=>e.stopPropagation());row.append(btn);
 }
 row.title=[r.description,r.current?'Working copy':'',r.conflict?'Unresolved conflicts':r.resolvedConflict?'Conflict resolved':''].filter(Boolean).join('\n');
 row.setAttribute('aria-label',row.title||'Empty description');
 list.append(row);
 });paint();
 }
 function paint(){
 for(const row of list.children){
 const id=row.dataset.id;
 row.classList.toggle('selected',selected.has(id));
 const ids=selected.has(id)?[...selected]:[id];
 row.dataset.vscodeContext=JSON.stringify({webviewSection:working||pick||merge||drag?.affected?'jjMiniBusy':historyState?.kind==='file'?'jjMiniFileHistory':historyState?.kind==='evolution'?'jjMiniEvolution':'jjMiniCommit',jjHistoryHit:!!dataRows.find(r=>r.id===id)?.historyHit,jjEvolutionOld:historyState?.kind==='evolution'&&id!==historyState.id,preventDefaultContextMenuItems:true,jjMiniFolder:folder,jjMiniClicked:id,jjMiniIds:JSON.stringify(ids),jjMiniSingle:ids.length===1,jjMiniPair:ids.length===2,jjMiniMutableSelection:!ids.some(i=>/^0+$/.test(i))});
 row.classList.toggle('source',!!highlight?.ids.includes(id)||!!pick?.ids.includes(id)||!!drag?.affected?.has(id));
 row.classList.toggle('target',id===(drag?.target||highlight?.target));
 row.classList.toggle('abandon',!!highlight?.abandon&&highlight.ids.includes(id));
 }
 list.classList.toggle('operation-active',!!(pick||merge||drag?.affected||working));
 bar.hidden=!pick&&!merge&&!drag?.affected&&!working;
 document.getElementById('modeText').textContent=pick?(pick.action==='squash'?'Squash into…':'Rebase onto…'):merge?'Select merge parents ('+selected.size+')':drag?.affected?'Drop onto destination':working?'Working…':'';
 document.getElementById('mergeApply').hidden=!merge;document.getElementById('mergeApply').disabled=selected.size<2;
 document.getElementById('cancel').hidden=!pick&&!merge;
 }
 function send(type,action,ids=[...selected],extra={}){if(working)return;working=true;paint();api.postMessage({type,action,ids,folder,...extra});}
 function select(id,e){
 if(e.shiftKey&&anchor){const a=dataRows.findIndex(r=>r.id===anchor),b=dataRows.findIndex(r=>r.id===id);if(a>=0&&b>=0)selected=new Set(dataRows.slice(Math.min(a,b),Math.max(a,b)+1).map(r=>r.id));}
 else if(e.ctrlKey||e.metaKey||merge){if(selected.has(id))selected.delete(id);else selected.add(id);anchor=id;}
 else{selected=new Set([id]);anchor=id;}paint();
 }
 function rowAt(e){return e.target.closest?.('.row')?.dataset.id;}
 list.addEventListener('click',e=>{
 if(Date.now()<ignoreClick)return;
 const id=rowAt(e);if(!id)return;
 if(pick){if(!pick.ids.includes(id)&&!(pick.action==='squash'&&/^0+$/.test(id))){highlight={ids:pick.ids,target:id};pick=null;paint();api.postMessage({type:'target',id});}return;}
 if(historyState){if(!working&&(!e.ctrlKey&&!e.metaKey&&!e.shiftKey)&&(historyState.kind==='evolution'||dataRows.find(r=>r.id===id)?.historyHit)){select(id,{});send('historyDiff',null,[id]);}return;}
 if(!working)select(id,e);
 });
 list.addEventListener('dblclick',e=>{const id=rowAt(e);if(!historyState&&id&&!/^0+$/.test(id)&&!e.target.closest('.row-diff')&&!e.ctrlKey&&!e.metaKey&&!e.shiftKey&&!pick&&!merge&&!working&&Date.now()>=ignoreClick)send('action','edit',[id]);});
 // Native VS Code menu reads the row's context before dispatching a command.
 list.addEventListener('contextmenu',e=>{
 const id=rowAt(e);if(!id||working||pick||merge)return;
 if(!selected.has(id))select(id,{});
 });
 function descendants(id){const set=new Set([id]);let changed=true;while(changed){changed=false;for(const r of dataRows)if(!set.has(r.id)&&r.parents.some(p=>set.has(p))){set.add(r.id);changed=true;}}return set;}
 list.addEventListener('pointerdown',e=>{const id=rowAt(e);if(historyState||e.button!==0||e.ctrlKey||e.metaKey||e.shiftKey||!id||/^0+$/.test(id)||working||pick||merge)return;drag={id,x:e.clientX,y:e.clientY,pointer:e.pointerId,ids:selected.has(id)?[...selected]:[id]};});
 function clearDrag(){if(drag?.affected)ignoreClick=Date.now()+300;drag=null;paint();}
 document.addEventListener('pointermove',e=>{
 if(!drag||drag.pointer!==e.pointerId)return;if(!(e.buttons&1)){clearDrag();return;}
 if(!drag.affected){if(Math.hypot(e.clientX-drag.x,e.clientY-drag.y)<6)return;if(drag.ids.some(id=>/^0+$/.test(id))){clearDrag();return;}drag.affected=drag.ids.length===1?descendants(drag.id):new Set(drag.ids);selected=new Set(drag.ids);try{list.setPointerCapture(e.pointerId);}catch{}}
 e.preventDefault();const id=document.elementFromPoint(e.clientX,e.clientY)?.closest('.row')?.dataset.id;drag.target=id&&!drag.affected.has(id)?id:null;paint();
 },true);
 document.addEventListener('pointerup',e=>{if(!drag||drag.pointer!==e.pointerId)return;const d=drag;clearDrag();if(d.affected&&d.target){e.preventDefault();highlight={ids:[...d.affected],target:d.target};send('dragRebase',null,d.ids,{target:d.target});}},true);
 document.addEventListener('pointercancel',clearDrag);window.addEventListener('blur',clearDrag);
 document.getElementById('cancel').onclick=()=>{if(pick){pick=null;api.postMessage({type:'cancel'});}merge=false;paint();};
 document.getElementById('mergeApply').onclick=()=>{merge=false;send('batch','merge');};
 function titleAction(action){if(historyState&&action!=='refresh')return;if(action==='refresh'){api.postMessage({type:'refresh'});return;}if(working)return;if(action==='fetch'){if(!pick&&!merge&&!drag)send('fetch',null,[]);return;}if(action==='merge'){merge=!merge;selected.clear();paint();}else if(['undo','redo'].includes(action))send('history',action,[]);}
 const historyBar=document.getElementById('fileHistory');
 function historyNavigate(step){
 if(working||!historyState)return;
 const hits=dataRows.filter(r=>historyState.kind==='evolution'||r.historyHit),index=hits.findIndex(r=>selected.has(r.id));
 const next=hits[index<0?(step>0?0:hits.length-1):index+step];if(!next)return;
 select(next.id,{});list.querySelector('[data-id="'+next.id+'"]')?.scrollIntoView({block:'nearest'});send('historyDiff',null,[next.id]);
 }
 document.getElementById('historyPrev').onclick=()=>historyNavigate(-1);
 document.getElementById('historyNext').onclick=()=>historyNavigate(1);
 document.getElementById('historyExit').onclick=()=>{if(!working)api.postMessage({type:'historyExit'});};
 document.getElementById('historyMore').onclick=()=>{if(!working)api.postMessage({type:'historyMore'});};
 document.addEventListener('keydown',e=>{if(historyState){if(e.key==='Escape'&&!working){api.postMessage({type:'historyExit'});return;}if(e.key==='Enter'&&rowAt(e)&&!working){e.preventDefault();e.target.click();}return;}if(e.key==='Escape'){clearDrag();if(pick){pick=null;api.postMessage({type:'cancel'});}merge=false;paint();}else if(e.key==='Enter'&&!merge&&rowAt(e)&&!e.target.closest('.row-diff')){if(pick)e.target.click();else if(!working&&!/^0+$/.test(rowAt(e))){e.preventDefault();send('action','edit',[rowAt(e)]);}}});
 window.addEventListener('message',({data:m})=>{
 if(m.type==='titleAction'){titleAction(m.action);return;}
 if(m.type==='nativeStart'){selected=new Set(m.ids);working=true;paint();return;}
 if(m.type==='pickTarget'){pick={ids:m.ids,action:m.action};paint();return;}if(m.type==='highlight'){highlight=m;pick=null;paint();return;}if(m.type==='done'){working=false;pick=null;highlight=null;merge=false;paint();return;}
 if(m.type==='rows'){
 const nextKey=JSON.stringify([m.history?.kind,m.history?.path,m.history?.id]);
 if(nextKey!==historyKey){historyKey=nextKey;selected.clear();anchor=null;document.scrollingElement.scrollTop=0;}
 historyState=m.history||null;historyBar.hidden=!historyState;
 if(historyState){
 document.getElementById('historyName').textContent=(historyState.kind==='file'?'File History: '+historyState.path:'Evolution: '+historyState.id.slice(0,12));
 document.getElementById('historyName').title=historyState.path||historyState.id;
 document.getElementById('historyCount').textContent=historyState.error|| (historyState.kind==='file'?historyState.shown+' / '+historyState.total+(historyState.capped?'+':'')+' changes · exact path':historyState.total+' versions');
 document.getElementById('historyMore').hidden=historyState.kind!=='file'||historyState.shown>=historyState.total||historyState.limit>=5000;
 document.getElementById('historyExit').title=historyState.canBack?'Back to File History':'Exit history mode';
 }
 if(folder!==m.folder){folder=m.folder;selected.clear();anchor=null;document.scrollingElement.scrollTop=0;}if(drag)clearDrag();
 message.hidden=!!m.rows.length;message.textContent=m.rows.length?'':'No revisions.';
 render(m.rows);
 }else if(m.type==='empty'){historyState=null;historyBar.hidden=true;folder=null;selected.clear();render([]);message.textContent=m.message;message.hidden=false;}
 });
 api.postMessage({type:'ready'});
}
function miniHtml(nonce){
 return '<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'nonce-'+nonce+'\'; script-src \'nonce-'+nonce+'\'"><style nonce="'+nonce+'">'+graphHighlightCss+fileHistoryCss+'html,body{margin:0;padding:0;background:var(--vscode-sideBar-background);color:var(--vscode-sideBar-foreground,var(--vscode-foreground));font-family:var(--vscode-font-family);font-size:var(--vscode-font-size);overflow-x:hidden}#canvas{position:relative;--graph-width:36px}#graph{position:absolute;top:0;left:0;pointer-events:none;overflow:visible}#list{margin:0;padding:0}.row{height:22px;line-height:22px;box-sizing:border-box;padding:0 6px 0 var(--graph-width);display:flex;align-items:center;gap:5px;white-space:nowrap;overflow:hidden}.description{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis}.refs{display:flex;flex:0 1 auto;min-width:0;max-width:60%;gap:3px;overflow:hidden;flex-shrink:0}.refs:empty{display:none}.ref{display:inline-flex;flex:0 0 auto;align-items:center;gap:3px;min-width:min-content;max-width:100%;height:17px;padding:0 5px;border-radius:9px;background:var(--ref-color);color:#101010;font-size:11px;font-weight:500;line-height:17px;box-sizing:border-box}.ref svg{flex:none}.ref span{overflow:hidden;text-overflow:ellipsis;min-width:min(6ch,100%);max-width:16ch}.ref.remote{background:transparent;border:1px solid var(--vscode-descriptionForeground);color:var(--vscode-descriptionForeground);font-style:italic}.row:hover{background:var(--vscode-list-hoverBackground)}.row-diff{display:none;flex:none;width:20px;height:20px;padding:2px;align-items:center;justify-content:center;border-radius:3px}.row:hover .row-diff,.row:focus-within .row-diff{display:inline-flex}.row-diff:hover{background:var(--vscode-toolbar-hoverBackground)}.operation-active .row-diff{display:none!important}.row.current .description{font-weight:750}.row.current:not(.selected) .description{color:var(--vscode-foreground)}#fileHistory{position:sticky;top:0;z-index:5;background:var(--vscode-sideBar-background);border-bottom:1px solid var(--vscode-panel-border);padding:4px 6px;font-size:11px}#fileHistory .history-line{display:flex;align-items:center;gap:4px}#historyName,#historyCount{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}#historyCount{color:var(--vscode-descriptionForeground)}.row.history-miss .description,.row.history-miss .refs{opacity:.48}.row.history-hit,.row.source:not(.abandon){position:relative}.row.history-hit::before,.row.source:not(.abandon)::before{content:"";position:absolute;left:2px;top:1px;bottom:1px;width:3px;border-radius:2px;background:var(--jj-graph-highlight-label);pointer-events:none}.row.history-hit .description{font-weight:650}#message{padding:8px 12px;color:var(--vscode-descriptionForeground);white-space:pre-wrap;overflow-wrap:anywhere}#message[hidden]{display:none}.row{user-select:none;cursor:default}.row.selected{background:var(--vscode-list-activeSelectionBackground);color:var(--vscode-list-activeSelectionForeground)}.row.source,.row.source:hover{background:var(--jj-graph-highlight);color:var(--vscode-foreground)}.row.history-hit,.row.history-hit:hover{background:var(--jj-file-history-fill);color:var(--vscode-foreground)}.row.history-hit.selected,.row.history-hit.selected:hover{background:var(--jj-file-history-active);color:var(--vscode-foreground)}.row.target{background:rgba(55,148,255,.22)}.row.abandon{background:rgba(244,67,54,.16);text-decoration:line-through;outline:1px solid #f48771;outline-offset:-1px}#tools,#mode{display:flex;gap:3px;align-items:center;padding:3px 6px;background:var(--vscode-sideBar-background);border-bottom:1px solid var(--vscode-panel-border)}#tools{position:sticky;top:0;z-index:4}#mode{position:sticky;top:0;z-index:3;font-size:11px}#modeText{flex:1}button{font:inherit;color:var(--vscode-foreground);background:transparent;border:0;cursor:pointer;padding:3px 6px}button:hover{background:var(--vscode-toolbar-hoverBackground)}button:disabled{opacity:.45;cursor:default}[hidden]{display:none!important}</style></head><body><div id="fileHistory" hidden><div class="history-line"><span id="historyName"></span><button id="historyExit" aria-label="Exit history mode">×</button></div><div class="history-line"><span id="historyCount"></span><button id="historyPrev" title="Previous change">↑</button><button id="historyNext" title="Next change">↓</button></div><button id="historyMore" hidden>Load Older Revisions</button></div><div id="mode" hidden><span id="modeText"></span><button id="mergeApply" hidden>Merge</button><button id="cancel">Cancel</button></div><div id="message">Loading JJ history…</div><div id="canvas"><div id="list" role="list"></div><svg id="graph" aria-hidden="true"></svg></div><script nonce="'+nonce+'">('+client.toString()+')('+graphPaths.toString()+','+JSON.stringify(workingCopyColor)+');</script></body></html>';
}
module.exports={registerMiniGraph,parseRows,miniHtml};
