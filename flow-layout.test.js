'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const FlowLayout = require('./flow-layout.js');

const group = (id, count, rate, inputs, extra = []) => ({
  id, count, outs: rate ? [{ item: id, rate }, ...extra] : extra,
  inputs: inputs.map(([from, r]) => ({ item: from, from, rate: r })),
});

function check(groups, positions) {
  const r = FlowLayout.route(FlowLayout.solve(groups), positions);
  assert.equal(r.failed, 0, 'every belt connects');
  const arriving = new Map();
  r.belts.forEach(b => {
    const end = b.points[b.points.length - 1].join();
    arriving.set(end, (arriving.get(end) || 0) + b.flow);
    b.points.slice(1).forEach(([x2, y2], i) => {
      const [x1, y1] = b.points[i];
      r.blocks.forEach(bl => bl.machines.forEach(m => {
        const mx = bl.x + m.x, my = bl.y + m.y;
        assert.ok(Math.max(x1, x2) <= mx || Math.min(x1, x2) >= mx + m.w ||
          Math.max(y1, y2) <= my || Math.min(y1, y2) >= my + m.h, `${b.item} runs behind ${bl.id}`);
      }));
    });
  });
  r.blocks.forEach(bl => {
    const got = bl.machines.flatMap(m => m.ports.filter(p => p.role === 'in'))
      .reduce((s, p) => s + (arriving.get([bl.x + p.x, bl.y + p.y].join()) || 0), 0);
    assert.ok(Math.abs(got - bl.group.inputs.reduce((s, p) => s + p.rate, 0)) < 1e-6, `${bl.id} is fully fed`);
  });
  r.routers.forEach(j => assert.ok(j.ins <= 3 && j.outs <= 3 && Math.min(j.ins, j.outs) === 1, 'buildable junction'));
  return r;
}

const frames = [
  group('ore', 2, 180, []), group('ingot', 6, 165, [['ore', 180]]),
  group('plate', 3, 60, [['ingot', 90]]), group('rod', 5, 66, [['ingot', 75]]),
  group('screw', 3, 120, [['rod', 30]]), group('rip', 2, 9, [['plate', 60], ['screw', 120]]),
  group('frame', 3, 5, [['rip', 9], ['rod', 36]]), group('out', 1, 0, [['frame', 5]]),
];

test('modular frames: only the unavoidable crossings beside the assemblers', () => {
  assert.ok(check(frames).crossings.length <= 3);
});

test('a dragged block keeps every belt connected and clear of machines', () => {
  check(frames, { screw: { x: 20, y: -30 } });
});

test('wide recipes, byproducts and production loops', () => {
  check([
    group('a', 9, 90, []), group('b', 4, 40, [['d', 10]]), group('c', 1, 10, []),
    group('d', 7, 70, [['a', 90], ['b', 40], ['c', 5], ['e', 20]], [{ item: 'waste', rate: 12, stub: true }]),
    group('e', 12, 20, [['c', 5]]), group('out', 1, 0, [['d', 60]]),
  ]);
});
