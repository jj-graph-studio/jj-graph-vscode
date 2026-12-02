function lanes(rows){
 let active=[],nextColor=0;const visible=new Set(rows.map(r=>r.id));
 return rows.map(r=>{
 let lane=active.findIndex(x=>x.id===r.id);const incoming=lane>=0;
 if(!incoming){lane=active.length;active.push({id:r.id,color:nextColor++});}
 const before=active.slice(),color=before[lane].color,after=before.filter((_,i)=>i!==lane);
 const parents=[...new Set(r.parents)].filter(id=>visible.has(id));let insertion=lane;
 for(const [i,id] of parents.entries())if(!after.some(x=>x.id===id))after.splice(insertion++,0,{id,color:i===0?color:nextColor++});
 const edges=[];
 for(const [i,x] of before.entries()){
 if(i===lane){if(incoming)edges.push({from:i,to:i,color,part:'top'});continue;}
 const j=after.findIndex(y=>y.id===x.id);edges.push({from:i,to:i,color:x.color,part:'top'},{from:i,to:j,color:x.color,part:'bottom'});
 }
 for(const id of parents){const j=after.findIndex(x=>x.id===id);edges.push({from:lane,to:j,color:after[j].color,part:'bottom'});}
 active=after;return {...r,lane,color,edges,width:Math.max(before.length,after.length),hiddenParents:r.parents.filter(id=>!visible.has(id)).length};
 });
}
module.exports={lanes};
