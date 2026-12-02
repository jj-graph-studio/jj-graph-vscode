// Shared compact hover renderer; all data is inserted as text, never HTML.
function installCommitHover({getRow,request,enabled,container}){
 const hover=document.createElement('div');hover.className='jj-hover';hover.hidden=true;document.body.append(hover);
 let timer,id=null,lastX=0,lastY=0,over=false,token=0;
 function hide(){clearTimeout(timer);id=null;token++;hover.hidden=true;}
 function position(){const w=hover.offsetWidth,h=hover.offsetHeight;hover.style.left=Math.max(4,Math.min(lastX+12,innerWidth-w-4))+'px';hover.style.top=Math.max(4,Math.min(lastY+18,innerHeight-h-4))+'px';}
 function text(parent,cls,value){const n=document.createElement('div');n.className=cls;n.textContent=value;parent.append(n);return n;}
 function show(d){
 hover.replaceChildren();
 text(hover,'jj-hover-author',d.author+(d.date?' · '+d.date:''));
 text(hover,'jj-hover-description',d.description||'(empty description)');
 const stats=text(hover,'jj-hover-stats',d.files.length+' files changed');
 if(d.stats){const a=document.createElement('span');a.className='jj-add';a.textContent=', '+d.stats.added+' insertions(+)';stats.append(a);const b=document.createElement('span');b.className='jj-remove';b.textContent=', '+d.stats.removed+' deletions(-)';stats.append(b);}
 const refs=[...d.bookmarks,...d.remotes.filter(r=>!d.bookmarks.includes(r.split('@')[0]))];if(refs.length)text(hover,'jj-hover-refs',refs.join(' · '));
 text(hover,'jj-hover-id','Change '+d.change.slice(0,12)+'  ·  Commit '+d.id.slice(0,12));
 hover.hidden=false;position();
 }
 container.addEventListener('pointerover',e=>{
 const row=getRow(e.target);if(!row||!enabled())return;const next=row.dataset.id;if(!next||next===id)return;hide();id=next;lastX=e.clientX;lastY=e.clientY;const t=++token;timer=setTimeout(()=>{if(id===next&&enabled())request(next,t);},500);
 });
 container.addEventListener('pointermove',e=>{if(hover.hidden){lastX=e.clientX;lastY=e.clientY;}});
 container.addEventListener('pointerout',e=>{const a=getRow(e.target),b=getRow(e.relatedTarget);if(a&&a===b)return;clearTimeout(timer);setTimeout(()=>{if(!over&&id===a?.dataset.id)hide();},90);});
 hover.addEventListener('pointerenter',()=>{over=true;});hover.addEventListener('pointerleave',()=>{over=false;hide();});
 document.addEventListener('pointerdown',hide,true);document.addEventListener('scroll',hide,true);document.addEventListener('contextmenu',hide,true);window.addEventListener('blur',hide);
 return {hide,receive(m){if(m.id===id&&m.token===token&&enabled()&&m.details)show(m.details);}};
}
const hoverCss='.jj-hover{position:fixed;z-index:120;max-width:min(390px,calc(100vw - 8px));max-height:calc(100vh - 8px);overflow:auto;box-sizing:border-box;border:1px solid var(--vscode-editorHoverWidget-border,var(--vscode-panel-border));background:var(--vscode-editorHoverWidget-background,var(--vscode-editorWidget-background));color:var(--vscode-editorHoverWidget-foreground,var(--vscode-foreground));border-radius:4px;box-shadow:0 3px 10px #0005;font-size:12px;line-height:1.5;padding:8px;white-space:normal;overflow-wrap:anywhere}.jj-hover[hidden]{display:none}.jj-hover-author{color:var(--vscode-textLink-foreground)}.jj-hover-description{white-space:pre-wrap;max-height:140px;overflow:auto;margin:5px 0}.jj-hover-stats,.jj-hover-refs,.jj-hover-id{padding-top:5px;margin-top:5px;border-top:1px solid var(--vscode-panel-border)}.jj-hover-id{color:var(--vscode-descriptionForeground);font-family:var(--vscode-editor-font-family)}.jj-add{color:var(--vscode-gitDecoration-addedResourceForeground,#73c991)}.jj-remove{color:var(--vscode-gitDecoration-deletedResourceForeground,#f48771)}';
function detailCache(read){
 const cache=new Map();
 return async id=>{if(cache.has(id))return cache.get(id);const pending=Promise.resolve().then(()=>read(id));cache.set(id,pending);if(cache.size>100)cache.delete(cache.keys().next().value);try{return await pending;}catch(e){cache.delete(id);throw e;}};
}
module.exports={installCommitHover,hoverCss,detailCache};
