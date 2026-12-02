const vscode=require('vscode');
const keys=['user.name','user.email'];
const flag=scope=>scope==='repo'?'--repo':'--user';
const clean=s=>String(s).replace(/\r?\n$/,'');
async function identity(jj,scope){
 const args=['config','list','--include-overridden','-T','if(name == "user.name" || name == "user.email", name ++ "\\x1f" ++ value.as_string() ++ "\\x1f" ++ source ++ "\\x1f" ++ if(overridden,"yes","no") ++ "\\x1e")','user'];
 if(scope)args.splice(2,0,flag(scope));
 else args.splice(2,0,'--include-defaults');
 const raw=await jj(args);
 const result={};
 for(const row of raw.split('\x1e').filter(Boolean)){
 const [key,value,source,overridden]=row.split('\x1f');
 if(keys.includes(key)&&(!result[key]||overridden==='no'))result[key]={value,source,overridden:overridden==='yes'};
 }
 return result;
}
async function gitConfig(git,scope,key){
 try{return clean(await git(['config',scope,'--get',key]));}catch(e){if(e.code===1&&!e.stderr)return null;throw e;}
}
const validName=s=>typeof s==='string'&&s.length>0&&!s.startsWith('-')&&!/[\s\x00-\x1f\x7f]/.test(s);
const validValue=s=>typeof s==='string'&&s.trim().length>0&&!/[\x00-\x1f\x7f]/.test(s);
const displayUrl=s=>s.replace(/(https?:\/\/)[^/@\s]+@/gi,'$1[credentials]@');
function createSettings(jj,git){
 async function backend(){const root=(await jj(['git','root'])).trim();return args=>git(['--git-dir',root,...args]);}
 async function remotes(g){
 const names=(await g(['remote'])).split(/\r?\n/).filter(Boolean);
 return Promise.all(names.map(async name=>{
 const fetch=(await g(['remote','get-url','--all',name])).split(/\r?\n/).filter(Boolean);
 const push=(await g(['remote','get-url','--push','--all',name])).split(/\r?\n/).filter(Boolean);
 const explicit=await gitConfig(g,'--local','remote.'+name+'.pushurl');
 return {name,fetch,push,explicit:explicit!==null};
 }));
 }
 async function read(){
 const [repo,global,effective]=await Promise.all([identity(jj,'repo'),identity(jj,'global'),identity(jj)]);
 for(const values of [repo,global])for(const k of keys)if(values[k])values[k].overridden=!(effective[k]&&effective[k].source===values[k].source&&effective[k].value===values[k].value);
 const g=await backend();
 const list=await remotes(g);
 return {repo,global,effective,remotes:list.map(r=>({...r,fetch:r.fetch.map(displayUrl),push:r.push.map(displayUrl)}))};
 }
 async function updateIdentity(m){
 if(!['repo','global'].includes(m.scope))throw Error('Invalid config scope');
 const scope=m.scope, f=flag(scope), old=await identity(jj,scope);
 if(m.action==='remove'){
 if(!keys.some(k=>old[k]))return;
 if(await vscode.window.showWarningMessage('Remove JJ '+(scope==='repo'?'repository':'global')+' identity?',{modal:true,detail:'Removes only user.name and user.email at this scope.'},'Remove')!=='Remove')return;
 for(const k of keys)if(old[k])await jj(['config','unset',f,k]);
 return;
 }
 let values=[];
 if(m.action==='copy'){
 const g=await backend();
 values=await Promise.all(keys.map(k=>gitConfig(g,scope==='repo'?'--local':'--global',k)));
 if(!values.every(validValue))throw Error('Git '+(scope==='repo'?'local':'global')+' name and email must both be configured first.');
 if(await vscode.window.showInformationMessage('Copy Git identity to JJ?',{modal:true,detail:values.join('\n')+'\n\nOne-time copy. Future Git config changes are not synchronized.'},'Copy')!=='Copy')return;
 }else if(m.action==='edit'){
 const effective=await identity(jj);
 for(const k of keys){
 const value=await vscode.window.showInputBox({title:'JJ '+(scope==='repo'?'Repository':'Global')+' Identity',prompt:k==='user.name'?'User Name':'User Email',value:old[k]?.value??effective[k]?.value??'',validateInput:v=>validValue(v)?undefined:'Enter a non-empty value'});
 if(value===undefined)return;
 values.push(value);
 }
 }else throw Error('Invalid identity action');
 // Explicit TOML string prevents names that look like booleans or numbers being stored as non-strings.
 for(let i=0;i<keys.length;i++)await jj(['config','set',f,keys[i],JSON.stringify(values[i])]);
 }
 async function updateRemote(m){
 const g=await backend();
 const list=await remotes(g);
 const ask=async(title,value='',validate=validValue)=>vscode.window.showInputBox({title,value,validateInput:v=>validate(v)?undefined:'Enter a valid value'});
 if(m.action==='add'){
 const name=await ask('Remote Name','',s=>validName(s)&&s!=='git'&&!list.some(r=>r.name===s));
 if(name===undefined)return;
 const url=await ask('Fetch URL');
 if(url===undefined)return;
 await jj(['git','remote','add','--',name,url]);return;
 }
 const r=list.find(r=>r.name===m.name);
 if(!r||!validName(r.name)||r.name==='git')throw Error('Remote not found');
 if(m.action==='fetch'){await vscode.window.withProgress({location:vscode.ProgressLocation.Notification,title:'Fetching '+r.name},()=>jj(['git','fetch','--remote','exact:'+r.name]));return;}
 if(m.action==='remove'){
 if(await vscode.window.showWarningMessage('Remove remote '+r.name+'?',{modal:true,detail:'Removes the local remote configuration and its remote bookmarks. Does not delete branches on the server.'},'Remove')==='Remove')await jj(['git','remote','remove','--',r.name]);
 return;
 }
 if(m.action==='rename'){
 const name=await ask('Rename Remote',r.name,s=>validName(s)&&s!=='git'&&(s===r.name||!list.some(r=>r.name===s)));
 if(name&&name!==r.name)await jj(['git','remote','rename','--',r.name,name]);return;
 }
 if(m.action==='fetchUrl'||m.action==='pushUrl'){
 const push=m.action==='pushUrl';
 if((push?r.push:r.fetch).length!==1)throw Error('Multiple URLs configured. Edit them using Git config directly.');
 const url=await ask(push?'Push URL':'Fetch URL',(push?r.push:r.fetch)[0]);
 if(url===undefined)return;
 await jj(['git','remote','set-url',...(push?['--push',url,'--',r.name]:['--',r.name,url])]);return;
 }
 if(m.action==='resetPush'){
 if(!r.explicit)return;
 if(await vscode.window.showInformationMessage('Use Fetch URL for push?',{modal:true},'Reset')!=='Reset')return;
 await g(['config','--local','--unset-all','remote.'+r.name+'.pushurl']);return;
 }
 throw Error('Unknown remote action');
 }
 return {read,updateIdentity,updateRemote};
}
const css='#settingsPanel{position:fixed;right:0;top:37px;bottom:0;width:440px;max-width:100%;overflow:auto;z-index:105;box-sizing:border-box;background:var(--vscode-editor-background);border-left:1px solid var(--vscode-panel-border);box-shadow:-4px 0 14px #0003;padding:0 12px 14px}#settingsPanel[hidden]{display:none}#settingsPanel .settings-head{position:sticky;top:0;display:flex;align-items:center;justify-content:center;background:var(--vscode-editor-background);padding:10px 0;border-bottom:1px solid var(--vscode-panel-border);z-index:1;font-size:15px;font-weight:600}#settingsPanel .settings-close{position:absolute;right:0}#settingsPanel h3{font-size:15px;font-weight:600;text-align:center;margin:14px 0 10px}#settingsPanel .settings-section{border-bottom:1px solid var(--vscode-panel-border);padding-bottom:12px}#settingsPanel .identity-head{display:flex;align-items:center;justify-content:space-between;margin:12px 0 8px}#settingsPanel .identity-grid{display:grid;grid-template-columns:90px minmax(0,1fr);gap:5px;overflow-wrap:anywhere}#settingsPanel .muted{color:var(--vscode-descriptionForeground);font-size:12px}#settingsPanel .active{color:var(--vscode-gitDecoration-addedResourceForeground);font-size:12px}#settingsPanel .settings-actions{display:flex;justify-content:center;gap:10px;margin:10px 0;flex-wrap:wrap}#settingsPanel button{background:transparent;color:var(--vscode-foreground);padding:3px 6px;border-radius:3px;font:inherit}#settingsPanel button:hover{background:var(--vscode-toolbar-hoverBackground)}#settingsPanel button:disabled{opacity:.5;cursor:default}#settingsPanel .setting-action{display:inline-flex;align-items:center;gap:5px;font-size:12px}#settingsPanel .remote-grid{display:grid;grid-template-columns:minmax(55px,auto) minmax(0,1fr) 40px auto;align-items:center;gap:5px;padding:5px 0;border-bottom:1px solid var(--vscode-panel-border);font-size:12px}#settingsPanel .remote-url{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}#settingsPanel .remote-actions{display:flex;align-items:center;gap:0}#settingsPanel .remote-actions button{padding:3px}#settingsPanel .remote-name-cell{overflow:hidden;text-overflow:ellipsis}#settingsPanel .remote-note{text-align:center;margin-bottom:8px}#settingsPanel .setting-icon{width:14px;height:14px;flex:none}#settingsPanel .settings-error{white-space:pre-wrap;color:var(--vscode-errorForeground)}';
const markup='<aside id="settingsPanel" aria-label="Repository Settings" hidden><div class="settings-head">Repository Settings<button id="closeSettings" class="settings-close" title="Close" aria-label="Close">×</button></div><div id="settingsContent"></div></aside>';
function initSettings(api,canOpen){
 const panel=document.getElementById('settingsPanel'),content=document.getElementById('settingsContent');
 let busy=false,data=null;
 const el=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=text;return n;};
 const icons={edit:'M3 15l1-4L13 2l3 3-9 9z M11 4l3 3',remove:'M4 4l8 8M12 4l-8 8',copy:'M6 5h8v9H6z M3 11V2h8',fetch:'M8 2v9M4 7l4 4 4-4M3 13h10',add:'M8 3v10M3 8h10',rename:'M3 5h10M8 2v12',reset:'M3 7a5 5 0 1 1 1 5M3 3v4h4'};
 function button(title,icon,fn,withText=true){
 const b=el('button','setting-action');b.type='button';b.title=title;b.setAttribute('aria-label',title);b.disabled=busy;
 const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('viewBox','0 0 16 16');svg.setAttribute('class','setting-icon');svg.setAttribute('aria-hidden','true');
 const path=document.createElementNS(svg.namespaceURI,'path');path.setAttribute('d',icons[icon]);path.setAttribute('fill','none');path.setAttribute('stroke','currentColor');path.setAttribute('stroke-width','1.4');path.setAttribute('stroke-linejoin','round');path.setAttribute('stroke-linecap','round');svg.append(path);b.append(svg);if(withText)b.append(document.createTextNode(title));b.onclick=fn;return b;
 }
 function send(type,details={}){if(busy)return;busy=true;render();api.postMessage({type,...details});}
 function render(){
 content.replaceChildren();
 if(!data){content.append(el('p','muted',busy?'Loading settings…':'Settings unavailable'));return;}
 const users=el('section','settings-section');users.append(el('h3','','User Details'));
 for(const [scope,title] of [['repo','Repository'],['global','Global']]){
 const values=data[scope],head=el('div','identity-head');head.append(el('strong','',title));
 const states=['user.name','user.email'].map(k=>values[k]).filter(Boolean);
 head.append(el('span',states.some(v=>!v.overridden)?'active':'muted',!states.length?'Not set':states.every(v=>v.overridden)?'Overridden':states.some(v=>v.overridden)?'Partly active':'Active'));users.append(head);
 const grid=el('div','identity-grid');
 for(const [key,label] of [['user.name','User Name:'],['user.email','User Email:']]){
 grid.append(el('span','muted',label),el('span',values[key]?'':'muted',values[key]?.value??'Not set'));
 }
 users.append(grid);
 const actions=el('div','settings-actions');
 actions.append(button('Edit','edit',()=>send('settingsIdentity',{scope,action:'edit'})),button('Use Git '+(scope==='repo'?'Local':'Global'),'copy',()=>send('settingsIdentity',{scope,action:'copy'})));
 if(states.length)actions.append(button('Remove','remove',()=>send('settingsIdentity',{scope,action:'remove'})));
 users.append(actions);
 }
 const effective=el('div','muted');effective.append(el('strong','','Effective JJ identity'));
 for(const k of ['user.name','user.email']){const v=data.effective[k];effective.append(el('div','',v?(v.value||'Not set')+' · '+v.source:'Not set'));}
 users.append(effective);content.append(users);
 const section=el('section','settings-section');section.append(el('h3','','Remote Configuration'),el('div','muted remote-note','Git backend · shared with Git when colocated'));
 const header=el('div','remote-grid');for(const t of ['Remote','URL','Type','Action'])header.append(el('strong','',t));section.append(header);
 for(const r of data.remotes){
 for(const [type,urls] of [['Fetch',r.fetch],['Push',r.push]]){
 const row=el('div','remote-grid');const name=el('span','remote-name-cell',type==='Fetch'?r.name:'');name.title=r.name;row.append(name);
 const url=el('span','remote-url',urls.join(', '));url.title=urls.join('\n');row.append(url,el('span','muted',type));
 const acts=el('div','remote-actions');const doIt=action=>send('settingsRemote',{name:r.name,action});
 if(type==='Fetch')acts.append(button('Fetch','fetch',()=>doIt('fetch'),false),button('Edit Fetch URL','edit',()=>doIt('fetchUrl'),false),button('Rename Remote','rename',()=>doIt('rename'),false));
 else{acts.append(button('Edit Push URL','edit',()=>doIt('pushUrl'),false));if(r.explicit)acts.append(button('Use Fetch URL','reset',()=>doIt('resetPush'),false));acts.append(button('Remove Remote','remove',()=>doIt('remove'),false));}
 row.append(acts);section.append(row);
 }
 }
 const actions=el('div','settings-actions');actions.append(button('Add Remote','add',()=>send('settingsRemote',{action:'add'})));section.append(actions);content.append(section);
 const advanced=el('div','settings-actions');advanced.append(button('Advanced Config','edit',()=>send('config'),true));content.append(advanced);
 }
 document.getElementById('settings').onclick=()=>{if(!canOpen())return;if(!panel.hidden){panel.hidden=true;return;}panel.hidden=false;busy=false;send('settingsRead');};
 document.getElementById('closeSettings').onclick=()=>{panel.hidden=true;};
 document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!panel.hidden){panel.hidden=true;e.preventDefault();}});
 window.addEventListener('message',({data:m})=>{if(m.type==='settingsData'){data=m.data;busy=false;render();}if(m.type==='settingsError'){busy=false;render();content.prepend(el('p','settings-error',m.message));}if(m.type==='settingsDone'){busy=false;render();}});
 return {isOpen:()=>!panel.hidden};
}
module.exports={createSettings,css,markup,initSettings};
