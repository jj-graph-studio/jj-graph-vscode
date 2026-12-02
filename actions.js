const vscode=require('vscode');
const valid=id=>typeof id==='string'&&/^[a-f0-9]{40,64}$/.test(id);
async function writeWithImmutable(jj,args,verify){
 try{return await jj(args);}
 catch(e){
 const message=String(e.stderr||e.message||'');
 if(!/immutable/i.test(message)||!/(--ignore-immutable|is immutable|immutable commit|immutable commits)/i.test(message)||/root commit/i.test(message))throw e;
 const choice=await vscode.window.showWarningMessage('Rewrite immutable commits?',{modal:true,detail:message.slice(0,2000)+'\n\nThis may rewrite published history and its descendants. Ignore protection for this operation only?'},'Ignore Immutable');
 if(choice!=='Ignore Immutable')return null;
 if(verify)await verify();
 return jj(['--ignore-immutable',...args]);
 }
}
function pickBookmark(names){
 return new Promise(resolve=>{
 const picker=vscode.window.createQuickPick();
 picker.title='Set Bookmark';
 picker.placeholder='Select existing bookmark or enter a new name.';
 const existing=new Set(names);
 const items=names.map(name=>({label:name,name}));
 function update(){
 const name=picker.value.trim();
 const valid=name&&name===picker.value&&!name.startsWith('-')&&!/[\s\x00-\x1f\x7f]/.test(name)&&!name.includes('@');
 const filtered=items.filter(item=>item.label.toLowerCase().includes(name.toLowerCase()));
 picker.items=valid&&!existing.has(name)?[...filtered,{label:name,description:'Create new bookmark',name,alwaysShow:true}]:filtered;
 if(name){const exact=picker.items.find(item=>item.name===name);if(exact)picker.activeItems=[exact];}
 }
 const subscriptions=[picker.onDidChangeValue(update),picker.onDidAccept(()=>{
 const item=picker.selectedItems[0]||picker.activeItems[0];
 if(item){resolve(item.name);picker.hide();}
 }),picker.onDidHide(()=>{resolve(undefined);for(const subscription of subscriptions)subscription.dispose();picker.dispose();})];
 update();picker.show();
 });
}
async function runAction(jj,id,action,confirmAbandon,pickSquash,confirmSquash){
 if(!valid(id))throw Error('Invalid revision');
 const verify=async()=>{const exists=(await jj(['log','--no-graph','-r',id,'-T','commit_id'])).trim();if(exists!==id)throw Error('Revision changed. Refresh and try again.');};
 await verify();
 switch(action){
 case 'copy':{
 const change=(await jj(['log','--no-graph','-r',id,'-T','change_id'])).trim();
 await vscode.env.clipboard.writeText(change);return false;
 }
 case 'edit':return (await writeWithImmutable(jj,['edit',id],verify))!==null;
 case 'squash':{
 const target=await pickSquash(id);
 if(!target)return false;
 const check=async()=>{await verify();const exists=(await jj(['log','--no-graph','-r',target.rev,'-T','commit_id'])).trim();if(exists!==target.rev)throw Error('Destination changed. Refresh and try again.');};
 await check();
 const sourceMessage=(await jj(['log','--no-graph','-r',id,'-T','description'])).trimEnd();
 const targetMessage=(await jj(['log','--no-graph','-r',target.rev,'-T','description'])).trimEnd();
 const message=[targetMessage,sourceMessage].filter(Boolean).join('\n\n');
 if(!await confirmSquash({source:id,target:target.rev,sourceLabel:(await jj(['log','--no-graph','-r',id,'-T','change_id.short()'])).trim(),targetLabel:target.label,sourceDescription:sourceMessage.split('\n')[0],targetDescription:targetMessage.split('\n')[0],relation:target.relation}))return false;
 await check();
 return (await writeWithImmutable(jj,['squash','--from',id,'--into',target.rev,'-m',message],check))!==null;
 }
 case 'duplicate':return (await writeWithImmutable(jj,['duplicate',id],verify))!==null;
 case 'child':return (await writeWithImmutable(jj,['new',id],verify))!==null;
 case 'before':return (await writeWithImmutable(jj,['new','--insert-before',id],verify))!==null;
 case 'after':return (await writeWithImmutable(jj,['new','--insert-after',id],verify))!==null;
 case 'bookmark':{
 const raw=await jj(['bookmark','list','-T','if(!remote, name ++ "\n", "")']);
 const names=[...new Set(raw.split('\n').filter(Boolean))].sort((a,b)=>a.localeCompare(b));
 const name=await pickBookmark(names);
 if(!name)return false;
 await verify();
 return (await writeWithImmutable(jj,['bookmark','set','--allow-backwards','-r',id,'--',name],verify))!==null;
 }
 case 'abandon':{
 const revset='('+id+')::';
 const result=await jj(['log','--no-graph','-r',revset,'-T','commit_id ++ "\\x1f" ++ change_id.short() ++ " " ++ description.first_line() ++ "\\x1e"']);
 const parse=raw=>raw.split('\x1e').filter(Boolean).map(x=>{const i=x.indexOf('\x1f');return {id:x.slice(0,i),label:x.slice(i+1)};});
 const entries=parse(result);
 if(!entries.length||!entries.every(e=>valid(e.id))||!entries.some(e=>e.id===id))throw Error('Could not determine descendants safely');
 if(!await confirmAbandon(entries))return false;
 const verifyDescendants=async()=>{
 const now=parse(await jj(['log','--no-graph','-r',revset,'-T','commit_id ++ "\\x1f" ++ change_id.short() ++ " " ++ description.first_line() ++ "\\x1e"']));
 if(now.map(e=>e.id).sort().join(' ')!==entries.map(e=>e.id).sort().join(' '))throw Error('Descendants changed. Refresh and confirm again.');
 };
 await verifyDescendants();
 return (await writeWithImmutable(jj,['abandon',entries.map(e=>e.id).join('|')],verifyDescendants))!==null;
 }
 default:throw Error('Unknown action');
 }
}

function validBookmarkName(name){
 return typeof name==='string'&&name.length>0&&name.length<=1024&&!/[\s\x00-\x1f\x7f@]/.test(name)&&!name.startsWith('-');
}
async function runBookmarkAction(jj,id,name,remote,action,git){
 if(!valid(id)||!validBookmarkName(name)||(remote!==null&&(!validBookmarkName(remote)||remote==='git')))throw Error('Invalid bookmark');
 const symbol=remote?name+'@'+remote:name;
 const verify=async()=>{
 const template=remote?'remote_bookmarks.map(|b| b.name() ++ "@" ++ b.remote()).join(" ")':'local_bookmarks.map(|b| b.name()).join(" ")';
 const refs=(await jj(['log','--no-graph','-r',id,'-T',template])).trim().split(/\s+/);
 if(!refs.includes(symbol))throw Error('Bookmark moved or no longer exists. Refresh and try again.');
 };
 await verify();
 if(action==='copy'){await vscode.env.clipboard.writeText(symbol);return false;}
 if(action==='child'||action==='edit')return runAction(jj,id,action);
 if(remote){
 if(action==='delete'){
 const choice=await vscode.window.showWarningMessage('Delete remote branch '+remote+'/'+name+'?',{modal:true,detail:'This deletes the branch on the remote Git server now. The local bookmark is preserved. JJ Undo cannot restore the remote branch.'},'Delete Remote');
 if(choice!=='Delete Remote')return false;
 await verify();
 const root=(await jj(['git','root'])).trim();
 const gitRun=args=>git(['--git-dir',root,...args]);
 const ref='refs/heads/'+name;
 await gitRun(['check-ref-format',ref]);
 const urls=(await gitRun(['remote','get-url','--push','--all',remote])).split(/\r?\n/).filter(Boolean);
 if(urls.length!==1)throw Error('Expected exactly one push URL for '+remote);
 const tracked=(await jj(['bookmark','list','--tracked','-T','if(remote, name ++ "@" ++ remote ++ "\\n", "")'])).split(/\r?\n/).includes(symbol);
 await vscode.window.withProgress({location:vscode.ProgressLocation.Notification,title:'Deleting '+remote+'/'+name},async()=>{
 // Push to the URL rather than the named remote so Git does not update its
 // tracking ref before JJ can untrack it. Lease protects against stale graph data.
 await gitRun(['push','--force-with-lease='+ref+':'+id,'--',urls[0],':'+ref]);
 try{
 if(tracked)await jj(['bookmark','untrack','--',symbol]);
 await jj(['--config','git.abandon-unreachable-commits=false','git','fetch','--remote','exact:'+remote,'--branch','exact:'+name]);
 }catch(e){
 vscode.window.showWarningMessage('Remote branch deleted, but JJ synchronization failed. Fetch or refresh manually: '+String(e.stderr||e.message));
 }
 });
 return true;
 }
 if(!['track','untrack'].includes(action))throw Error('Invalid remote bookmark action');
 const tracked=(await jj(['bookmark','list','--tracked','-T','if(remote, name ++ "@" ++ remote ++ "\\n", "")'])).split(/\r?\n/).includes(symbol);
 if((action==='track'&&tracked)||(action==='untrack'&&!tracked)){vscode.window.showInformationMessage(symbol+(tracked?' is already tracked.':' is not tracked.'));return false;}
 if(action==='track'){
 const choice=await vscode.window.showWarningMessage('Track '+symbol+'?',{modal:true,detail:'This may create or update the local bookmark of the same name.'},'Track');
 if(choice!=='Track')return false;
 }
 await verify();await jj(['bookmark',action,'--',symbol]);return true;
 }
 switch(action){
 case 'rename':{
 const next=await vscode.window.showInputBox({prompt:'Rename bookmark',value:name,validateInput:value=>validBookmarkName(value)?undefined:'Enter a valid bookmark name'});
 if(!next||next===name)return false;
 await verify();await jj(['bookmark','rename','--',name,next]);return true;
 }
 case 'delete':{
 const choice=await vscode.window.showWarningMessage('Delete bookmark '+name+'?',{modal:true,detail:'The commits are not abandoned. A later push may also delete the tracked remote bookmark.'},'Delete Bookmark');
 if(choice!=='Delete Bookmark')return false;
 await verify();await jj(['bookmark','delete','--','exact:'+name]);return true;
 }
 case 'push':{
 const remotes=[...new Set((await jj(['git','remote','list'])).split(/\r?\n/).map(line=>line.trim().split(/\s+/)[0]).filter(Boolean))];
 if(!remotes.length){vscode.window.showInformationMessage('No Git remotes configured.');return false;}
 const dest=await vscode.window.showQuickPick(remotes.sort((a,b)=>a==='origin'?-1:b==='origin'?1:a.localeCompare(b)),{title:'Push '+name,placeHolder:'Select remote'});
 if(!dest)return false;
 const choice=await vscode.window.showWarningMessage('Push '+name+' to '+dest+'?',{modal:true,detail:'Updates this remote bookmark only. This may rewrite its history if the local bookmark has moved backwards.'},'Push');
 if(choice!=='Push')return false;
 await verify();
 const args=['git','push','--remote',dest,'--bookmark','exact:'+name];
 await vscode.window.withProgress({location:vscode.ProgressLocation.Notification,title:'Pushing '+name+' to '+dest},()=>jj(args));
 return true;
 }
 default:throw Error('Unknown bookmark action');
 }
}


function connectedDag(rows,ids){
 const selected=new Set(ids),byId=new Map(rows.map(r=>[r.id,r]));
 if(!ids.length||selected.size!==ids.length||ids.some(id=>!byId.has(id)||/^0+$/.test(id)))return false;
 // Connectivity is undirected, but only along real parent edges within the selection.
 const links=new Map(ids.map(id=>[id,[]]));
 for(const id of ids)for(const p of byId.get(id).parents)if(selected.has(p)){links.get(id).push(p);links.get(p).push(id);}
 const seen=new Set(),queue=[ids[0]];
 while(queue.length){const id=queue.pop();if(seen.has(id))continue;seen.add(id);for(const p of links.get(id))if(!seen.has(p))queue.push(p);}
 if(seen.size!==ids.length)return false;
 // An omitted ancestor path connecting two selected commits is a gap.
 // The host checks the complete DAG, including revisions outside the visible graph.
 const pending=ids.flatMap(id=>byId.get(id).parents.filter(p=>!selected.has(p))),visited=new Set();
 while(pending.length){const id=pending.pop();if(selected.has(id))return false;if(visited.has(id))continue;visited.add(id);for(const p of byId.get(id)?.parents||[])pending.push(p);}
 return true;
}
async function runBatch(jj,ids,action,ui){
 if(!Array.isArray(ids)||!ids.length||ids.length>500||new Set(ids).size!==ids.length||ids.some(id=>!valid(id)||/^0+$/.test(id)))throw Error('Invalid selection');
 const revset=ids.join('|');
 const read=async()=>{const raw=await jj(['log','--no-graph','-r',revset,'-T','commit_id ++ "\\x1f" ++ parents.map(|p| p.commit_id()).join(" ") ++ "\\x1f" ++ change_id.short() ++ "\\x1f" ++ description.first_line() ++ "\\x1e"']);return raw.split('\x1e').filter(Boolean).map(row=>{const [id,parents,change,description]=row.split('\x1f');return {id,parents:parents.split(' ').filter(Boolean),change,description};});};
 const verify=async()=>{const rows=await read();if(rows.length!==ids.length||ids.some(id=>!rows.some(r=>r.id===id)))throw Error('Selection changed. Refresh and try again.');return rows;};
 const rows=await verify();
 if(action==='duplicate'){
 const check=async()=>{
 const current=await verify();
 if(!connectedDag(current,ids))throw Error('Select connected changes to duplicate.');
 const gap=(await jj(['log','--no-graph','-r','(('+revset+')::('+revset+')) ~ ('+revset+')','-n','1','-T','commit_id'])).trim();
 if(gap)throw Error('Selection has missing intermediate changes. Include them before duplicating.');
 };
 await check();
 return (await writeWithImmutable(jj,['duplicate',revset],check))!==null;
 }
 if(action==='merge'){
 if(ids.length<2)throw Error('Select at least two parents.');
 // Preserve explicit parent order rather than a revset union.
 return (await writeWithImmutable(jj,['new',...ids],verify))!==null;
 }
 if(action==='abandon'){
 const template='commit_id ++ "\\x1f" ++ change_id.short() ++ " " ++ description.first_line() ++ "\\x1e"';
 const readDesc=async()=>(await jj(['log','--no-graph','-r','('+revset+')::','-T',template])).split('\x1e').filter(Boolean).map(row=>{const [id,label]=row.split('\x1f');return {id,label};});
 const entries=await readDesc();
 if(!entries.length||entries.some(e=>!valid(e.id)||/^0+$/.test(e.id))||ids.some(id=>!entries.some(e=>e.id===id)))throw Error('Could not determine descendants safely');
 if(!await ui.confirmAbandon(entries))return false;
 const check=async()=>{await verify();const now=await readDesc();if(now.map(e=>e.id).sort().join(' ')!==entries.map(e=>e.id).sort().join(' '))throw Error('Descendants changed. Refresh and confirm again.');};
 await check();return (await writeWithImmutable(jj,['abandon',entries.map(e=>e.id).join('|')],check))!==null;
 }
 if(!['squash','rebase','rebaseTree'].includes(action))throw Error('Unknown batch action');
 if(action==='rebaseTree'&&ids.length!==1)throw Error('Select exactly one source for subtree rebase.');
 const target=await ui.pickTarget(ids,action);
 if(!target)return false;
 const readDescendants=async()=> (await jj(['log','--no-graph','-r','('+ids[0]+')::','-T','commit_id ++ "\\n"'])).trim().split(/\s+/).filter(Boolean).sort();
 let descendants=null;
 const check=async()=>{
 await verify();
 if(!valid(target.rev)||ids.includes(target.rev)||(action==='squash'&&/^0+$/.test(target.rev)))throw Error('Invalid destination');
 const exists=(await jj(['log','--no-graph','-r',target.rev,'-T','commit_id'])).trim();
 if(exists!==target.rev)throw Error('Destination changed. Refresh and try again.');
 if(action==='rebaseTree'){
 const current=await readDescendants();
 if(!current.includes(ids[0])||current.some(id=>!valid(id)))throw Error('Could not determine descendants.');
 if(current.includes(target.rev))throw Error('Cannot move a change onto its own descendant.');
 if(descendants&&descendants.join(' ')!==current.join(' '))throw Error('Descendants changed. Drag and confirm again.');
 descendants=current;
 }
 };
 await check();
 const targetMessage=(await jj(['log','--no-graph','-r',target.rev,'-T','description'])).trimEnd();
 const descriptions=await Promise.all([...rows].reverse().map(async r=>(await jj(['log','--no-graph','-r',r.id,'-T','description'])).trimEnd()));
 const sourceDescription=rows.length===1?rows[0].description:rows.map(r=>(r.description||'(empty description)')).join(' · ');
 if(!await ui.confirmTarget({action,source:ids[0],sources:ids,descendants:descendants||undefined,target:target.rev,sourceLabel:rows.length===1?rows[0].change:rows.length+' changes',targetLabel:target.label,sourceDescription,targetDescription:targetMessage.split('\n')[0],relation:target.relation}))return false;
 await check();
 const args=action==='squash'?['squash','--from',revset,'--into',target.rev,'-m',[targetMessage,...descriptions].filter(Boolean).join('\n\n')]:['rebase',action==='rebaseTree'?'-s':'-r',revset,'-d',target.rev];
 return (await writeWithImmutable(jj,args,check))!==null;
}

module.exports={runAction,writeWithImmutable,runBookmarkAction,runBatch,connectedDag};
