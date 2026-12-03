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
 // The first-parent connector belongs to the source branch, even when
 // its parent already occupies another lane. Secondary merge legs use
 // their own parent track color. Never recolor a branch at its join.
 for(const [index,id] of parents.entries()){const j=after.findIndex(x=>x.id===id);edges.push({from:lane,to:j,color:index===0?color:after[j].color,part:'bottom'});}
 active=after;return {...r,lane,color,edges,width:Math.max(before.length,after.length),hiddenParents:r.parents.filter(id=>!visible.has(id)).length};
 });
}
const workingCopyColor = 'var(--vscode-descriptionForeground,#808080)';

// This function is embedded in both webview scripts.
function graphPaths(rows, x, y) {
  const paths = [];
  const ends = new Map();
  for (let i = 0; i < rows.length - 1; i++) {
    const row = rows[i];
    const y1 = y(i);
    const y2 = y(i + 1);
    const dy = y2 - y1;
    for (const edge of row.edges) {
      if (edge.part !== 'bottom') continue;
      const x1 = x(edge.from);
      const x2 = x(edge.to);
      const curved = x1 !== x2;
      const workingCopy = Boolean(row.current && edge.from === row.lane);
      const track = workingCopy ? 'working-copy' : edge.color;
      // Keep the bend within one ordinary row, even when an expanded
      // commit detail panel separates the two node centers. A rightward
      // fork bends near its source; a leftward join bends near its target.
      // The remaining distance is a vertical extension, not a stretched S.
      let command = ' L'+x2+' '+y2;
      if (curved) {
        const bend = Math.min(dy, 22);
        const startY = x2 > x1 ? y1 : y2-bend;
        const endY = startY+bend;
        command = (startY > y1 ? ' L'+x1+' '+startY : '')
          + ' C'+x1+' '+(startY+bend*.8)+' '+x2+' '+(endY-bend*.8)+' '+x2+' '+endY
          + (endY < y2 ? ' L'+x2+' '+y2 : '');
      }
      const start = track+':'+x1+':'+y1;
      const end = track+':'+x2+':'+y2;
      let path = ends.get(start);
      if (path) {
        ends.delete(start);
        path.d += command;
        path.curved ||= curved;
      } else {
        path = {d:'M'+x1+' '+y1+command, color:edge.color, workingCopy, curved};
        paths.push(path);
      }
      if (!ends.has(end)) ends.set(end, path);
    }
  }
  return paths;
}

// Restore the v1.1.2 theme-aware highlight palette.
const graphHighlightCss=':root{--jj-graph-highlight:rgba(224,195,106,.24);--jj-graph-highlight-active:rgba(224,195,106,.40);--jj-graph-highlight-label:var(--vscode-editorWarning-foreground,#c6a249)}body.vscode-light,body.vscode-high-contrast-light{--jj-graph-highlight:rgba(183,145,36,.20);--jj-graph-highlight-active:rgba(183,145,36,.34)}';
// File History uses a lighter annotation fill and a stronger accent, separate
// from the v1.1.2 operation-selection palette.
const fileHistoryCss=':root{--jj-file-history-fill:rgba(214,168,50,.12);--jj-file-history-active:rgba(214,168,50,.25);--jj-file-history-accent:#d6a832}body.vscode-light,body.vscode-high-contrast-light{--jj-file-history-fill:rgba(170,121,0,.10);--jj-file-history-active:rgba(170,121,0,.20);--jj-file-history-accent:#996900}';
module.exports={lanes,graphPaths,workingCopyColor,graphHighlightCss,fileHistoryCss};
