const {test}=require('node:test');const assert=require('node:assert/strict');const {lanes}=require('./graph');
test('linear history',()=>{const r=lanes([{id:'a',parents:['b']},{id:'b',parents:['c']},{id:'c',parents:[]}]);assert.deepEqual(r.map(x=>x.lane),[0,0,0]);assert.equal(r[0].color,r[2].color);});
test('merge',()=>{const r=lanes([{id:'m',parents:['a','b']},{id:'a',parents:['c']},{id:'b',parents:['c']},{id:'c',parents:[]}]);assert.equal(r[0].edges.filter(e=>e.part==='bottom').length,2);assert.equal(r[3].width,1);});
test('filtered parent',()=>{const r=lanes([{id:'a',parents:['hidden']},{id:'b',parents:[]}]);assert.equal(r[1].lane,0);assert.equal(r[0].hiddenParents,1);});
