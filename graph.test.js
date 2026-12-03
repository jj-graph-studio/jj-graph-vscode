const {test}=require('node:test');const assert=require('node:assert/strict');const {lanes,graphPaths}=require('./graph');
test('linear history',()=>{const r=lanes([{id:'a',parents:['b']},{id:'b',parents:['c']},{id:'c',parents:[]}]);assert.deepEqual(r.map(x=>x.lane),[0,0,0]);assert.equal(r[0].color,r[2].color);});
test('merge',()=>{const r=lanes([{id:'m',parents:['a','b']},{id:'a',parents:['c']},{id:'b',parents:['c']},{id:'c',parents:[]}]);assert.equal(r[0].edges.filter(e=>e.part==='bottom').length,2);assert.equal(r[3].width,1);});
test('filtered parent',()=>{const r=lanes([{id:'a',parents:['hidden']},{id:'b',parents:[]}]);assert.equal(r[1].lane,0);assert.equal(r[0].hiddenParents,1);});

test('only outgoing working-copy segments turn gray, including merge branches', () => {
  const rows = lanes([
    {id:'tip', parents:['wc','side']},
    {id:'wc', parents:['base','merge','hidden'], current:true},
    {id:'side', parents:['root']},
    {id:'base', parents:['root']},
    {id:'merge', parents:['root']},
    {id:'root', parents:[]},
  ]);
  const paths = graphPaths(rows, lane => lane * 14 + 16, row => row * 22 + 11);
  const gray = paths.filter(path => path.workingCopy);
  assert.equal(gray.length, 2);
  assert.equal(rows[1].hiddenParents, 1);
  assert.ok(gray.every(path => /^M16 33 [LC].+ 55$/.test(path.d)));
  assert.ok(gray.some(path => path.curved));

  const branchPaths = paths.filter(path => !path.workingCopy);
  assert.ok(branchPaths.some(path => path.d === 'M16 11 L16 33'));
  assert.ok(branchPaths.some(path => path.d.startsWith('M16 55 L16 77')));
  const passThrough = branchPaths.find(path => path.color === rows[2].color);
  assert.match(passThrough.d, /44 55/);
});

test('working-copy styling stops at the next row center across expanded details', () => {
  const rows = lanes([
    {id:'wc', parents:['parent'], current:'@'},
    {id:'parent', parents:['root']},
    {id:'root', parents:[]},
  ]);
  const paths = graphPaths(rows, () => 16, i => [11, 153, 175][i]);
  assert.deepEqual(paths.map(({d, workingCopy}) => [d, workingCopy]), [
    ['M16 11 L16 153', true],
    ['M16 153 L16 175', false],
  ]);
});

test('side branch retains its own color through the joining curve',()=>{
 const rows=lanes([
  {id:'main',parents:['base']},
  {id:'side-tip',parents:['side-middle']},
  {id:'side-middle',parents:['base']},
  {id:'base',parents:['root']},
  {id:'root',parents:[]}
 ]);
 const side=rows[2],base=rows[3];
 assert.notEqual(side.color,base.color);
 assert.equal(side.color,rows[1].color);
 const join=side.edges.find(e=>e.part==='bottom'&&e.from===side.lane&&e.to===base.lane);
 assert.equal(join.color,side.color);
 const paths=graphPaths(rows,i=>16+i*14,i=>11+i*22);
 const branch=paths.find(p=>p.color===side.color&&p.d.startsWith('M30 33'));
 assert.ok(branch.curved);
 assert.match(branch.d,/^M30 33 L30 55 C.*16 77$/);
});
test('merge legs retain separate branch colors at both ends',()=>{
 const rows=lanes([
  {id:'merge',parents:['main','side']},
  {id:'main',parents:['base']},
  {id:'side',parents:['base']},
  {id:'base',parents:[]}
 ]);
 const outgoing=rows[0].edges.filter(e=>e.part==='bottom');
 assert.deepEqual(outgoing.map(e=>e.color),[rows[1].color,rows[2].color]);
 assert.notEqual(rows[1].color,rows[2].color);
 assert.equal(rows[2].edges.find(e=>e.part==='bottom'&&e.from===rows[2].lane).color,rows[2].color);
});

test('expanded detail rows lengthen a vertical track before a leftward join',()=>{
 const rows=[{lane:1,edges:[{from:1,to:0,color:1,part:'bottom'}]},{lane:0,edges:[]}];
 const compact=graphPaths(rows,i=>16+i*14,i=>[11,33][i])[0];
 const expanded=graphPaths(rows,i=>16+i*14,i=>[11,253][i])[0];
 assert.match(compact.d,/^M30 11 C30 [\d.]+ 16 [\d.]+ 16 33$/);
 assert.match(expanded.d,/^M30 11 L30 231 C30 248\.6 16 235\.4 16 253$/);
 assert.equal(expanded.color,1);
});
test('expanded detail rows preserve short rightward forks at their source',()=>{
 const rows=[{lane:0,edges:[{from:0,to:1,color:1,part:'bottom'}]},{lane:1,edges:[]}];
 const expanded=graphPaths(rows,i=>16+i*14,i=>[11,253][i])[0];
 assert.match(expanded.d,/^M16 11 C16 28\.6 30 [\d.]+ 30 33 L30 253$/);
});
test('expanded details leave unrelated straight tracks vertical',()=>{
 const rows=[{lane:0,edges:[{from:0,to:0,color:0,part:'bottom'},{from:1,to:1,color:1,part:'bottom'}]},{lane:0,edges:[]}];
 assert.deepEqual(graphPaths(rows,i=>16+i*14,i=>[11,253][i]).map(p=>p.d),['M16 11 L16 253','M30 11 L30 253']);
});
