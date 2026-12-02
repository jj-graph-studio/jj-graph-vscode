const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const source=fs.readFileSync(path.join(__dirname,'extension.js'),'utf8');
const menuSource=source.match(/ function showMenu\(event,r\)\{[\s\S]*?\n \}/)?.[0];
function fixture({selected=false,blocked=false}={}){
 const calls=[];
 const menu=new Function('previewIds','squash','mergeMode','settingsUI','selectedIds','selectRow','updateNativeContext',menuSource+'\nreturn showMenu;')(
 new Set(blocked?['row']:[]),null,null,{isOpen:()=>false},new Set(selected?['row']:[]),id=>calls.push(['select',id]),()=>calls.push(['context']));
 return {menu,calls};
}
function event(bookmark){
 return {target:{closest:selector=>{assert.equal(selector,'[data-jj-bookmark]');return bookmark?{}:null;}},
 stopPropagation(){assert.fail('Native menu must receive the event');},
 preventDefault(){assert.fail('Native menu must not be suppressed');}};
}
test('bookmark context reaches native webview menu without changing row selection',()=>{
 const {menu,calls}=fixture();
 menu(event(true),{id:'row'});
 assert.deepEqual(calls,[['context']]);
 assert.ok(!source.includes('part.oncontextmenu='));
 assert.ok(!source.includes('b.oncontextmenu='));
 assert.ok(source.includes('tr.oncontextmenu=e=>showMenu(e,r)'));
});
test('ordinary row context selects an unselected row',()=>{
 const {menu,calls}=fixture();
 menu(event(false),{id:'row'});
 assert.deepEqual(calls,[['select','row'],['context']]);
});
test('already selected rows and blocked states preserve selection',()=>{
 for(const options of [{selected:true},{blocked:true}]){
 const {menu,calls}=fixture(options);
 menu(event(false),{id:'row'});
 assert.deepEqual(calls,[['context']]);
 }
});
test('keyboard row context does not require a DOM target',()=>{
 const {menu,calls}=fixture();
 menu({}, {id:'row'});
 assert.deepEqual(calls,[['select','row'],['context']]);
});
