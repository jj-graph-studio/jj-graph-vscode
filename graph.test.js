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
