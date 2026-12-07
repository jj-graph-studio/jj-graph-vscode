// Shared file decorations for SCM's virtual URIs and actual Explorer files.
const labels={A:'Added',M:'Modified',D:'Deleted',R:'Renamed',C:'Copied'};
const colors={A:'added',M:'modified',D:'deleted',R:'renamed',C:'added'};
function decorationSpec(entry,explorer=false){
 if(!entry||!labels[entry.status])return undefined;
 const badge=entry.conflict?'!':entry.conflictUnknown?'?':entry.status;
 const tooltip=entry.conflict?'Unresolved conflict':entry.conflictUnknown?'Conflict status unavailable':labels[entry.status];
 return {badge,tooltip:explorer?'JJ: '+tooltip:tooltip,color:entry.conflict?'gitDecoration.conflictingResourceForeground':'gitDecoration.'+colors[entry.status]+'ResourceForeground',propagate:explorer};
}
function changedKeys(before,after){
 return [...new Set([...before.keys(),...after.keys()])].filter(k=>{
  const a=before.get(k),b=after.get(k);
  return a?.status!==b?.status||a?.conflict!==b?.conflict||a?.conflictUnknown!==b?.conflictUnknown;
 });
}
module.exports={labels,decorationSpec,changedKeys};
