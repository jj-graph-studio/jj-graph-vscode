// Shared repository coordination. Cache discovery, not mutable working-copy state.
const path=require('node:path');
const fs=require('node:fs/promises');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const exec=promisify(execFile);
function createRepositoryManager({discover=async cwd=>{
 const {stdout}=await exec('jj',['--no-pager','--color=never','root'],{cwd,timeout:15000,maxBuffer:1024*1024});
 const root=stdout.trim();
 if(!path.isAbsolute(root))throw Error('Invalid repository root.');
 return fs.realpath(root);
},now=Date.now,ttl=30000,maxRoots=64}={}){
 const roots=new Map(),pending=new Map(),writers=new Set();
 async function root(cwd,fresh=false){
 const key=path.resolve(cwd),cached=roots.get(key);
 if(!fresh&&cached&&now()-cached.at<ttl)return cached.root;
 if(pending.has(key))return pending.get(key);
 const work=Promise.resolve().then(()=>discover(key)).then(value=>{
 roots.delete(key);roots.set(key,{root:value,at:now()});
 while(roots.size>maxRoots)roots.delete(roots.keys().next().value);
 return value;
 },e=>{roots.delete(key);throw e;}).finally(()=>pending.delete(key));
 pending.set(key,work);return work;
 }
 function invalidate(cwd){roots.delete(path.resolve(cwd));}
 async function acquire(cwd){
 // Re-discover on writes so a replaced/nested repository cannot inherit a
 // stale lock identity. Canonical roots make different workspace paths agree.
 const key=await root(cwd,true);
 if(writers.has(key))throw Error('Another JJ operation is running in this repository. Try again when it finishes.');
 writers.add(key);let released=false;
 return ()=>{if(!released){released=true;writers.delete(key);}};
 }
 async function withWrite(cwd,fn){const release=await acquire(cwd);try{return await fn();}finally{release();}}
 return {root,invalidate,acquire,withWrite};
}
// At most one refresh query per consumer. A newer request invalidates an
// in-flight result and produces one trailing refresh, not an unbounded queue.
function createRefreshQueue(task){
 let generation=0,pending=false,running=null;
 async function drain(){
 try{
 while(pending){
 pending=false;const revision=generation;
 await task(()=>revision===generation);
 }
 }finally{running=null;}
 }
 return ()=>{
 generation++;pending=true;
 if(!running)running=Promise.resolve().then(drain);
 return running;
 };
}
const repository=createRepositoryManager();
module.exports={createRepositoryManager,createRefreshQueue,repository};
