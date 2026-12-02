const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const {createRepositoryManager,createRefreshQueue}=require('./repository');

test('repository discovery shares concurrent work and expires cached roots',async()=>{
 let now=0,calls=0;
 const cwd=path.resolve('mock-repo');
 const manager=createRepositoryManager({now:()=>now,discover:async()=>{calls++;return cwd;}});
 await Promise.all([manager.root(cwd),manager.root(cwd),manager.root(cwd)]);
 assert.equal(calls,1);
 for(let i=1;i<10;i++){now=i*3000;await manager.root(cwd);}
 assert.equal(calls,1);
 now=30000;await manager.root(cwd);assert.equal(calls,2);
 manager.invalidate(cwd);await manager.root(cwd);assert.equal(calls,3);
});

test('failed repository discovery is not cached',async()=>{
 let calls=0;
 const cwd=path.resolve('mock-repo');
 const manager=createRepositoryManager({discover:async()=>{if(++calls===1)throw Error('missing');return cwd;}});
 await assert.rejects(manager.root(cwd),/missing/);
 assert.equal(await manager.root(cwd),cwd);
 assert.equal(calls,2);
});

test('writes are exclusive for one root, not for unrelated repositories',async()=>{
 const a=path.resolve('repo-a'),b=path.resolve('repo-b');
 const manager=createRepositoryManager({discover:async cwd=>cwd===b?b:a});
 const release=await manager.acquire(a);
 try{
 await assert.rejects(manager.acquire(path.join(a,'nested')),/Another JJ operation/);
 const other=await manager.acquire(b);other();
 }finally{release();}
 await assert.rejects(manager.withWrite(a,async()=>{throw Error('cancelled');}),/cancelled/);
 const next=await manager.acquire(a);next();
});

test('overlapping refreshes coalesce and stale results are discarded',async()=>{
 let start,unblock,calls=0;const seen=[];
 const ready=new Promise(r=>start=r),blocked=new Promise(r=>unblock=r);
 const refresh=createRefreshQueue(async current=>{
 const n=++calls;if(n===1){start();await blocked;}
 if(current())seen.push(n);
 });
 const first=refresh();await ready;
 const second=refresh();const third=refresh();unblock();
 await Promise.all([first,second,third]);
 assert.equal(calls,2);assert.deepEqual(seen,[2]);
 await refresh();assert.deepEqual(seen,[2,3]);
});
