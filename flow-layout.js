'use strict';
// Flowchart layout. Every recipe is one block: a row of machines fed by shared
// "manifold" belts (a splitter or merger beside each machine), so blocks are joined
// by one belt per item instead of one belt per machine pair. Blocks are arranged to
// keep crossings low, then a grid pathfinder routes the belts around them.
//
// No DOM access. All coordinates are in grid cells; multiply by CELL for pixels.
const FlowLayout = (() => {
  const CELL = 16;
  const MACHINE_W = 8;
  // travel directions: 0 = east, 1 = south, 2 = west, 3 = north
  const DX = [1, 0, -1, 0], DY = [0, 1, 0, -1];
  const COST = { turn: 3, cross: 30, branch: 3, parallel: 0.5, port: 8, clash: 60 };
  const SEARCH_BUDGET = 2.5e6; // pathfinder steps, not time, so a plan always lays out the same way

  // ---------- blocks ----------

  // variant: cols 1 | 2 (two facing columns), center 'in' | 'out' (which belts run
  // between the columns), wrap 'N' | 'S' (side the outer belts loop round), rev (input order)
  function makeBlock(g, variant) {
    const n = g.count, nIn = g.inputs.length, nOut = g.outs.length;
    const pitch = Math.max(4, 2 * Math.max(nIn, nOut));
    const portY = (k, i) => pitch / 2 - (k - 1) + 2 * i;
    const ins = (variant.rev ? [...g.inputs].reverse() : g.inputs)
      .map(p => ({ item: p.item, role: 'in', rate: p.rate }));
    const outs = [...g.outs].reverse()
      .map(p => ({ item: p.item, role: 'out', rate: p.rate, stub: p.stub }));
    const machines = [], buses = [];
    const addMachine = (x, y, flip) => {
      machines.push({ x, y, w: MACHINE_W, h: pitch, flip, idx: machines.length, ports: [] });
      return machines.length - 1;
    };
    const arm = (mi, role, x, y) => {
      const m = machines[mi];
      m.ports.push({ x, y, role, dir: m.flip ? 2 : 0 });
      return { x, y };
    };
    const addBus = (lane, nodes, links, options) => buses.push({
      item: lane.item, role: lane.role, stub: lane.stub, per: lane.rate / n, nodes, links, options,
    });
    let box;

    if (n === 1) {
      addMachine(0, 0, false);
      ins.forEach((lane, i) => {
        const y = portY(nIn, i);
        arm(0, 'in', 0, y);
        addBus(lane, [{ x: 0, y, arms: [], count: 1 }], [], [{ node: 0, x: -2, y, dir: 0 }]);
      });
      outs.forEach((lane, i) => {
        const y = portY(nOut, i);
        arm(0, 'out', MACHINE_W, y);
        addBus(lane, [{ x: MACHINE_W, y, arms: [], count: 1 }], [],
          [{ node: 0, x: MACHINE_W + 2, y, dir: 0 }]);
      });
      box = { x0: -1, y0: 0, x1: MACHINE_W + 1, y1: pitch };
    } else if (variant.cols === 1) {
      const mx = 2 * nIn, height = n * pitch;
      for (let i = 0; i < n; i++) addMachine(mx, i * pitch, false);
      const column = (lane, x, offset, edge, outerX) => {
        const inward = lane.role === 'in';
        const nodes = machines.map((m, i) => ({
          x, y: m.y + offset, arms: [arm(i, lane.role, edge, m.y + offset)], count: 1,
        }));
        const options = [
          { node: 0, x, y: -1, dir: inward ? 1 : 3 },
          { node: n - 1, x, y: height + 1, dir: inward ? 3 : 1 },
        ];
        if (outerX !== null) nodes.forEach((nd, i) => options.push({ node: i, x: outerX, y: nd.y, dir: 0 }));
        addBus(lane, nodes, nodes.slice(1).map(() => []), options);
      };
      ins.forEach((lane, i) => column(lane, 2 * i, portY(nIn, nIn - 1 - i), mx, i === 0 ? -2 : null));
      const right = mx + MACHINE_W;
      outs.forEach((lane, i) => column(lane, right + 2 + 2 * i, portY(nOut, i), right,
        i === nOut - 1 ? right + 2 * nOut + 2 : null));
      box = { x0: -1, y0: 0, x1: right + 2 * nOut + 1, y1: height };
    } else {
      const center = !nIn ? 'out' : !nOut ? 'in' : variant.center;
      const mid = center === 'in' ? ins : outs;
      const outer = center === 'in' ? outs : [...ins].reverse();
      const rows = Math.ceil(n / 2), height = rows * pitch, south = variant.wrap === 'S';
      const lx = 2 * outer.length, lr = lx + MACHINE_W;
      const rx = lr + 2 * mid.length + 2, rr = rx + MACHINE_W;
      for (let i = 0; i < n; i++) {
        addMachine(i < rows ? lx : rx, (i % rows) * pitch, (i < rows) === (center === 'in'));
      }
      mid.forEach((lane, i) => {
        const offset = portY(mid.length, i), x = lr + 2 + 2 * i, inward = lane.role === 'in';
        const nodes = [];
        for (let r = 0; r < rows; r++) {
          const y = r * pitch + offset, arms = [arm(r, lane.role, lr, y)];
          if (r + rows < n) arms.push(arm(r + rows, lane.role, rx, y));
          nodes.push({ x, y, arms, count: arms.length });
        }
        const options = [];
        if (south || !outer.length) options.push({ node: 0, x, y: -1, dir: inward ? 1 : 3 });
        if (!south || !outer.length) options.push({ node: rows - 1, x, y: height + 1, dir: inward ? 3 : 1 });
        addBus(lane, nodes, nodes.slice(1).map(() => []), options);
      });
      outer.forEach((lane, j) => {
        const offset = portY(outer.length, j), inward = lane.role === 'in';
        const ax = lx - 2 - 2 * j, bx = rr + 2 + 2 * j;
        const left = [], right = [];
        for (let i = 0; i < n; i++) {
          const y = (i % rows) * pitch + offset;
          (i < rows ? left : right).push({
            x: i < rows ? ax : bx, y, arms: [arm(i, lane.role, i < rows ? lx : rr, y)], count: 1,
          });
        }
        const wrapY = south ? height + 1 + j : -1 - j;
        const nodes = south ? [...left, ...right.reverse()] : [...left.reverse(), ...right];
        const links = nodes.slice(1).map((_, i) => (i === rows - 1 ? [[ax, wrapY], [bx, wrapY]] : []));
        const endY = south ? -1 : height + 1;
        const endDir = (endY < 0) === inward ? 1 : 3;
        const options = [
          { node: 0, x: ax, y: endY, dir: endDir },
          { node: n - 1, x: bx, y: endY, dir: endDir },
        ];
        if (j === outer.length - 1) {
          nodes.forEach((nd, i) => options.push(nd.x === ax
            ? { node: i, x: ax - 2, y: nd.y, dir: inward ? 0 : 2 }
            : { node: i, x: bx + 2, y: nd.y, dir: inward ? 2 : 0 }));
        }
        addBus(lane, nodes, links, options);
      });
      const loops = outer.length ? outer.length + 1 : 0;
      box = {
        x0: -1, x1: rr + 2 * outer.length + 1,
        y0: south ? 0 : -loops, y1: south ? height + loops : height,
      };
    }
    return { id: g.id, group: g, machines, buses, box };
  }

  function variantsOf(g) {
    const revs = g.inputs.length > 1 ? [false, true] : [false];
    const list = revs.map(rev => ({ cols: 1, rev }));
    if (g.count > 3) {
      const centers = g.inputs.length && g.outs.length ? ['in', 'out'] : ['in'];
      const wraps = g.inputs.length && g.outs.length ? ['S', 'N'] : ['S'];
      for (const center of centers) for (const wrap of wraps) for (const rev of revs) {
        list.push({ cols: 2, center, wrap, rev });
      }
    }
    return list;
  }

  // ---------- pathfinder ----------

  class Heap {
    constructor() { this.k = []; this.v = []; }
    get size() { return this.k.length; }
    push(key, val) {
      const { k, v } = this;
      let i = k.length;
      k.push(key); v.push(val);
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (k[p] <= key) break;
        k[i] = k[p]; v[i] = v[p]; i = p;
      }
      k[i] = key; v[i] = val;
    }
    pop() {
      const { k, v } = this;
      const top = v[0], key = k.pop(), val = v.pop(), n = k.length;
      if (n) {
        let i = 0;
        for (;;) {
          let c = 2 * i + 1;
          if (c >= n) break;
          if (c + 1 < n && k[c + 1] < k[c]) c++;
          if (k[c] >= key) break;
          k[i] = k[c]; v[i] = v[c]; i = c;
        }
        k[i] = key; v[i] = val;
      }
      return top;
    }
  }

  // Route every net. A net is one item: a tree from its producer to each consumer.
  // Belts may cross at right angles (at a cost) but never overlap or enter a block.
  function routeNets(blocks, nets, passes, stats) {
    const margin = 6 + nets.length;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    blocks.forEach(b => {
      minX = Math.min(minX, b.x + b.box.x0); maxX = Math.max(maxX, b.x + b.box.x1);
      minY = Math.min(minY, b.y + b.box.y0); maxY = Math.max(maxY, b.y + b.box.y1);
    });
    minX -= margin; minY -= margin;
    const cols = maxX - minX + margin + 1, rows = maxY - minY + margin + 1, size = cols * rows;
    // shortcut: on huge plans head straight for the target; belts may take a few extra crossings
    const haste = size > 150000 ? 3 : 1;
    const cellOf = (x, y) => (y - minY) * cols + (x - minX);
    const step = [1, cols, -1, -cols];
    const blocked = new Uint8Array(size), pinned = new Uint8Array(size);
    const horiz = new Int16Array(size), vert = new Int16Array(size), reserved = new Int16Array(size);
    for (let x = 0; x < cols; x++) { blocked[x] = 1; blocked[size - 1 - x] = 1; }
    for (let y = 0; y < rows; y++) { blocked[y * cols] = 1; blocked[y * cols + cols - 1] = 1; }
    blocks.forEach(b => {
      for (let y = b.y + b.box.y0; y <= b.y + b.box.y1; y++) {
        const c = cellOf(b.x + b.box.x0, y);
        blocked.fill(1, c, c + b.box.x1 - b.box.x0 + 1);
      }
    });
    const optionsOf = end => end.block.buses[end.bus].options.map((o, index) => ({
      index, dir: o.dir, cell: cellOf(end.block.x + o.x, end.block.y + o.y),
    }));
    blocks.forEach(b => b.buses.forEach((bus, i) => {
      if (bus.stub) blocked[optionsOf({ block: b, bus: i })[stubOption(bus)].cell] = 1;
    }));
    const only = new Uint8Array(size);
    const exit = new Int16Array(size); // the lane out of a port: others may pass straight across, never turn (-1: two ports face off, both may)
    const routes = nets.map((net, i) => {
      const src = optionsOf(net.src), sinks = net.sinks.map(optionsOf);
      [src, ...sinks].forEach((opts, k) => opts.forEach(o => {
        reserved[o.cell] = i + 1;
        if (opts.length > 2) return;
        only[o.cell] = 1;
        const away = step[k ? (o.dir + 2) % 4 : o.dir];
        for (let c = o.cell + away, far = 0; far < 6 && !blocked[c]; c += away, far++) exit[c] = exit[c] ? -1 : i + 1;
      }));
      return { id: i + 1, src, sinks, paths: [], cost: Infinity };
    });

    const gScore = new Float64Array(size * 4).fill(Infinity), from = new Int32Array(size * 4);
    let touched = [];

    // force: allow running over other nets' belts, at a price; the caller then moves them
    function search(net, starts, targets, force) {
      touched.forEach(s => { gScore[s] = Infinity; });
      touched = [];
      const heap = new Heap();
      let tx0 = Infinity, tx1 = -Infinity, ty0 = Infinity, ty1 = -Infinity;
      const goals = new Map();
      targets.forEach(t => {
        goals.set(t.cell, t);
        const x = t.cell % cols, y = (t.cell / cols) | 0;
        tx0 = Math.min(tx0, x); tx1 = Math.max(tx1, x); ty0 = Math.min(ty0, y); ty1 = Math.max(ty1, y);
      });
      const guess = c => {
        const x = c % cols, y = (c / cols) | 0;
        return haste * (Math.max(0, tx0 - x, x - tx1) + Math.max(0, ty0 - y, y - ty1));
      };
      const relax = (state, g, prev) => {
        if (g >= gScore[state]) return;
        if (gScore[state] === Infinity) touched.push(state);
        gScore[state] = g; from[state] = prev;
        heap.push(g + guess(state >> 2), state);
      };
      // entering `cell` while travelling `d`; null if not allowed
      const enter = (cell, d) => {
        const flat = d % 2 === 0, same = flat ? horiz : vert, other = flat ? vert : horiz;
        if (blocked[cell] || same[cell] === net.id || other[cell] === net.id) return null;
        const clash = pinned[cell] || same[cell];
        if (clash && !force) return null;
        const owner = reserved[cell];
        if (owner && owner !== net.id && only[cell]) return null;
        const side = flat ? cols : 1;
        return 1 + (clash ? COST.clash : 0) + (other[cell] ? COST.cross : 0) + (owner && owner !== net.id ? COST.port : 0) +
          (same[cell + side] || same[cell - side] ? COST.parallel : 0);
      };
      starts.forEach(s => {
        if (!s.branch) { if (!blocked[s.cell] && (force || (!horiz[s.cell] && !vert[s.cell]))) relax(s.cell * 4 + s.dir, 0, -1); return; }
        const next = s.cell + step[s.dir], c = enter(next, s.dir);
        if (c !== null) relax(next * 4 + s.dir, c + COST.branch, -2 - s.cell);
      });
      let best = Infinity, bestState = -1, bestGoal = null;
      const giveUp = force ? Infinity : stats.steps + 300000;
      while (heap.size) {
        if (heap.k[0] >= best || stats.steps > giveUp) break;
        const state = heap.pop(), cell = state >> 2, d = state & 3, g = gScore[state];
        stats.steps++;
        const crossing = d % 2 === 0 ? vert[cell] : horiz[cell];
        const goal = goals.get(cell);
        if (goal && !crossing && d !== (goal.dir + 2) % 4) {
          const total = g + (d === goal.dir ? 0 : COST.turn);
          if (total < best) { best = total; bestState = state; bestGoal = goal; }
        }
        const straight = crossing || (!force && exit[cell] > 0 && exit[cell] !== net.id);
        for (let nd = 0; nd < 4; nd++) {
          if (nd === (d + 2) % 4 || (straight && nd !== d)) continue;
          const next = cell + step[nd], c = enter(next, nd);
          if (c !== null) relax(next * 4 + nd, g + c + (nd === d ? 0 : COST.turn), state);
        }
      }
      if (bestState < 0) return null;
      const cells = [];
      let s = bestState;
      while (s >= 0) { cells.push(s >> 2); s = from[s]; }
      if (s <= -2) cells.push(-2 - s);
      return { cells: cells.reverse(), goal: bestGoal, cost: best };
    }

    const dirBetween = (a, b) => step.indexOf(b - a);
    function occupy(net, path, startDir) {
      const { cells, goal } = path;
      cells.forEach((c, i) => {
        const dIn = i ? dirBetween(cells[i - 1], c) : startDir;
        const dOut = i < cells.length - 1 ? dirBetween(c, cells[i + 1]) : goal.dir;
        for (const d of [dIn, dOut]) if (d !== null) (d % 2 ? vert : horiz)[c] = net.id;
        if (i === 0 || i === cells.length - 1 || dIn !== dOut) pinned[c] = 1;
      });
    }
    function clear(net) {
      net.paths.forEach(p => p.cells.forEach(c => {
        if (horiz[c] !== net.id && vert[c] !== net.id) return;
        if (horiz[c] === net.id) horiz[c] = 0;
        if (vert[c] === net.id) vert[c] = 0;
        pinned[c] = 0;
      }));
    }
    // where a later consumer may split off the belts already laid for this net
    function branchStarts(net) {
      const used = new Map();
      const mark = (c, d) => used.set(c, (used.get(c) || 0) | (1 << d));
      const junctions = new Set();
      net.paths.forEach((p, pi) => {
        p.cells.forEach((c, i) => {
          if (i) mark(c, dirBetween(c, p.cells[i - 1]));
          if (i < p.cells.length - 1) mark(c, dirBetween(c, p.cells[i + 1]));
          else mark(c, p.goal.dir);
        });
        if (pi) junctions.add(p.cells[0]); else mark(p.cells[0], (p.srcDir + 2) % 4);
      });
      const starts = [];
      used.forEach((mask, cell) => {
        if (exit[cell] > 0 && exit[cell] !== net.id) return;
        if (!junctions.has(cell)) {
          if (horiz[cell] && vert[cell] && horiz[cell] !== vert[cell]) return;
          if (step.some(s => junctions.has(cell + s))) return;
        }
        for (let d = 0; d < 4; d++) if (!(mask & (1 << d))) starts.push({ cell, dir: d, branch: true });
      });
      return starts;
    }
    // lift every net this path runs over, and queue it to be laid again
    let evictions = 0;
    const queue = [];
    function evict(net, { cells, goal }) {
      const hit = new Set();
      cells.forEach((c, i) => {
        const dIn = i ? dirBetween(cells[i - 1], c) : null;
        const dOut = i < cells.length - 1 ? dirBetween(c, cells[i + 1]) : goal.dir;
        const turns = dIn === null || dIn !== dOut;
        const flat = dOut % 2 === 0;
        const ids = pinned[c] || turns ? [horiz[c], vert[c]] : [flat ? horiz[c] : vert[c]];
        ids.forEach(id => { if (id && id !== net.id) hit.add(id); });
      });
      hit.forEach(id => {
        const other = routes[id - 1];
        evictions++;
        clear(other);
        other.paths = [];
        if (!queue.includes(other)) queue.push(other);
      });
    }
    function layEvicted() {
      while (queue.length) {
        const net = queue.shift();
        net.failed = 0;
        routeNet(net, near[net.id - 1]);
      }
    }
    function routeNet(net, order) {
      net.paths = []; net.cost = 0;
      for (const si of order) {
        const starts = net.paths.length ? branchStarts(net) : net.src;
        let path = search(net, starts, net.sinks[si]);
        if (!path && evictions < 4 * nets.length) {
          path = search(net, starts, net.sinks[si], true);
          if (path) evict(net, path);
        }
        if (!path) { net.cost += 1e5; net.failed = (net.failed || 0) + 1; continue; }
        path.sink = si;
        const first = net.paths.length === 0;
        if (first) {
          path.srcOption = net.src.find(o => o.cell === path.cells[0]);
          path.srcDir = path.srcOption.dir;
        }
        occupy(net, path, first ? path.srcDir : null);
        net.paths.push(path);
        net.cost += path.cost;
      }
    }
    const distance = (net, si) => {
      const a = net.src[0].cell, b = net.sinks[si][0].cell;
      return Math.abs(a % cols - b % cols) + Math.abs(((a / cols) | 0) - ((b / cols) | 0));
    };
    const near = routes.map(net => net.sinks.map((_, i) => i).sort((a, b) => distance(net, a) - distance(net, b)));
    const sequence = routes.map((_, i) => i).sort((a, b) =>
      distance(routes[a], near[a][0]) - distance(routes[b], near[b][0]) || a - b);
    sequence.forEach(i => routeNet(routes[i], near[i]));
    layEvicted();
    for (let pass = 0; pass < passes; pass++) {
      // lift each net and lay it again now that the others are known
      let improved = false;
      for (const i of sequence) {
        const net = routes[i];
        clear(net);
        const before = net.cost;
        net.failed = 0;
        routeNet(net, near[i]);
        if (near[i].length > 1 && haste === 1) {
          const keep = { paths: net.paths, cost: net.cost, failed: net.failed };
          clear(net);
          net.failed = 0;
          routeNet(net, [...near[i]].reverse());
          if (net.cost >= keep.cost) {
            clear(net);
            net.failed = 0;
            routeNet(net, near[i]);
          }
        }
        layEvicted();
        if (net.cost < before - 1e-6) improved = true;
      }
      if (!improved) break;
    }
    return {
      cost: routes.reduce((s, r) => s + r.cost, 0),
      failed: routes.reduce((s, r) => s + (r.failed || 0), 0),
      nets: routes.map(r => ({
        paths: r.paths.map(p => ({
          sink: p.sink, sinkOption: p.goal.index, srcOption: p.srcOption ? p.srcOption.index : null,
          points: p.cells.map(c => [c % cols + minX, ((c / cols) | 0) + minY]),
        })),
      })),
    };
  }

  // ---------- belts & junctions ----------

  const stubOption = bus => (bus.options.length > 1 ? 1 : 0);
  const samePoint = (a, b) => a[0] === b[0] && a[1] === b[1];
  function simplify(points) {
    const out = [];
    points.forEach(p => {
      if (out.length && samePoint(out[out.length - 1], p)) return;
      const n = out.length;
      if (n > 1 && ((out[n - 1][0] === p[0] && out[n - 2][0] === p[0]) ||
                    (out[n - 1][1] === p[1] && out[n - 2][1] === p[1]))) out.pop();
      out.push(p);
    });
    return out;
  }

  // Turn manifolds and routed nets into belts (direction = direction of flow), put a
  // junction wherever three or more meet, and join the plain corners.
  function assemble(blocks, nets, routed) {
    const pieces = [];
    const add = (points, flow, item, groups, extra) => {
      const pts = simplify(points);
      if (pts.length > 1) pieces.push({ points: pts, flow, item, groups: new Set(groups), ...extra });
    };
    const entry = new Map();
    nets.forEach((net, i) => routed.nets[i].paths.forEach(p => {
      if (p.srcOption !== null) entry.set(net.src.block.buses[net.src.bus], p.srcOption);
      const s = net.sinks[p.sink];
      entry.set(s.block.buses[s.bus], p.sinkOption);
    }));

    blocks.forEach(b => b.buses.forEach(bus => {
      const at = (x, y) => [b.x + x, b.y + y];
      const oi = bus.stub ? stubOption(bus) : entry.get(bus);
      const opt = bus.options[oi ?? 0], inward = bus.role === 'in';
      const lay = (pts, flow, extra) => add(inward ? pts : [...pts].reverse(), flow, bus.item, [b.id],
        bus.stub ? { stub: true, ...extra } : extra);
      const total = bus.nodes.reduce((s, nd) => s + nd.count, 0);
      const nd = bus.nodes[opt.node];
      lay([at(opt.x, opt.y), at(nd.x, nd.y)], bus.per * total, bus.stub ? { stubEnd: true } : undefined);
      let before = 0;
      bus.links.forEach((via, k) => {
        before += bus.nodes[k].count;
        const a = bus.nodes[k], c = bus.nodes[k + 1];
        const pts = [at(a.x, a.y), ...via.map(p => at(p[0], p[1])), at(c.x, c.y)];
        if (opt.node <= k) lay(pts, bus.per * (total - before));
        else lay(pts.reverse(), bus.per * before);
      });
      bus.nodes.forEach(n => n.arms.forEach(a => lay([at(n.x, n.y), at(a.x, a.y)], bus.per)));
    }));

    nets.forEach((net, i) => {
      const paths = routed.nets[i].paths;
      const key = p => p[0] + ',' + p[1];
      const where = new Map();
      paths.forEach((p, pi) => p.points.forEach((pt, k) => {
        if (pi === 0 || k > 0) where.set(key(pt), [pi, k]);
      }));
      const children = paths.map(() => []);
      paths.forEach((p, pi) => {
        if (!pi) return;
        const [parent, k] = where.get(key(p.points[0]));
        children[parent].push({ k, pi });
      });
      const totals = [], served = [];
      for (let pi = paths.length - 1; pi >= 0; pi--) {
        totals[pi] = net.sinks[paths[pi].sink].rate + children[pi].reduce((s, c) => s + totals[c.pi], 0);
        served[pi] = [net.sinks[paths[pi].sink].block.id, ...children[pi].flatMap(c => served[c.pi])];
      }
      paths.forEach((p, pi) => {
        const cuts = [...new Set([0, ...children[pi].map(c => c.k), p.points.length - 1])].sort((a, b) => a - b);
        for (let c = 1; c < cuts.length; c++) {
          const beyond = children[pi].filter(ch => ch.k >= cuts[c]);
          add(p.points.slice(cuts[c - 1], cuts[c] + 1),
            net.sinks[p.sink].rate + beyond.reduce((s, ch) => s + totals[ch.pi], 0), net.item,
            [net.src.block.id, net.sinks[p.sink].block.id, ...beyond.flatMap(ch => served[ch.pi])],
            { trunk: true });
        }
      });
    });

    const ends = new Map();
    pieces.forEach(p => {
      for (const [pt, side] of [[p.points[0], 'out'], [p.points[p.points.length - 1], 'in']]) {
        const k = pt[0] + ',' + pt[1];
        if (!ends.has(k)) ends.set(k, { x: pt[0], y: pt[1], in: [], out: [] });
        ends.get(k)[side].push(p);
      }
    });
    const routers = [], dead = new Set();
    ends.forEach(e => {
      if (e.in.length + e.out.length > 2) {
        const type = e.out.length > 1 ? 'split' : 'merge';
        const flowOut = e.out[0] && e.out[0].points;
        const dir = flowOut ? [0, 1, 2, 3].find(d => Math.sign(flowOut[1][0] - flowOut[0][0]) === DX[d] &&
          Math.sign(flowOut[1][1] - flowOut[0][1]) === DY[d]) : 0;
        routers.push({ x: e.x, y: e.y, type, dir, item: (e.in[0] || e.out[0]).item,
          ins: e.in.length, outs: e.out.length,
          groups: new Set([...e.in, ...e.out].flatMap(p => [...p.groups])) });
      } else if (e.in.length === 1 && e.out.length === 1 && e.in[0] !== e.out[0]) {
        const a = e.in[0], z = e.out[0]; // z continues a
        a.points = simplify([...a.points, ...z.points]);
        z.groups.forEach(g => a.groups.add(g));
        a.trunk = a.trunk || z.trunk;
        a.stubEnd = a.stubEnd || z.stubEnd;
        dead.add(z);
        const last = a.points[a.points.length - 1];
        const far = ends.get(last[0] + ',' + last[1]);
        far.in[far.in.indexOf(z)] = a;
      }
    });
    const belts = pieces.filter(p => !dead.has(p));
    return { belts, routers, crossings: findCrossings(belts) };
  }

  // Points where two belts cross, with the vertical belt that hops over the other.
  function findCrossings(belts) {
    const flat = [], tall = [];
    belts.forEach((b, belt) => {
      for (let i = 1; i < b.points.length; i++) {
        const [x1, y1] = b.points[i - 1], [x2, y2] = b.points[i];
        if (y1 === y2) flat.push({ belt, y: y1, a: Math.min(x1, x2), b: Math.max(x1, x2) });
        else tall.push({ belt, x: x1, a: Math.min(y1, y2), b: Math.max(y1, y2) });
      }
    });
    const hits = [];
    tall.forEach(v => flat.forEach(h => {
      if (v.x > h.a && v.x < h.b && h.y > v.a && h.y < v.b) hits.push({ x: v.x, y: h.y, over: v.belt, under: h.belt });
    }));
    return hits;
  }

  // ---------- arrangement ----------

  function rng(seed) {
    let s = seed;
    return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  }

  function layerGroups(groups) {
    const byId = new Map(groups.map(g => [g.id, g]));
    const consumers = new Map(groups.map(g => [g.id, []]));
    const producers = new Map(groups.map(g => [g.id, []]));
    const mark = new Map();
    // ignore the edge that closes a production loop
    const visit = g => {
      mark.set(g.id, 1);
      g.inputs.forEach(p => {
        const src = byId.get(p.from);
        if (mark.get(src.id) === 1) return;
        producers.get(g.id).push(src.id);
        consumers.get(src.id).push(g.id);
        if (!mark.has(src.id)) visit(src);
      });
      mark.set(g.id, 2);
    };
    groups.forEach(g => { if (!mark.has(g.id)) visit(g); });
    const depth = new Map();
    const depthOf = id => {
      if (!depth.has(id)) depth.set(id, producers.get(id).reduce((d, p) => Math.max(d, depthOf(p) + 1), 0));
      return depth.get(id);
    };
    groups.forEach(g => depthOf(g.id));
    // slide suppliers right, next to whatever they feed, when that shortens belts
    [...groups].sort((a, b) => depth.get(b.id) - depth.get(a.id)).forEach(g => {
      const out = consumers.get(g.id);
      if (out.length && producers.get(g.id).length <= out.length) {
        depth.set(g.id, Math.min(...out.map(c => depth.get(c))) - 1);
      }
    });
    const least = Math.min(...depth.values());
    depth.forEach((d, id) => depth.set(id, d - least));
    return depth;
  }

  function arrange(groups) {
    const depth = layerGroups(groups);
    const layers = Array.from({ length: Math.max(...depth.values()) + 1 }, () => []);
    const node = new Map();
    groups.forEach(g => {
      const nd = { id: g.id, group: g, near: [], d: depth.get(g.id) };
      node.set(g.id, nd);
      layers[nd.d].push(nd);
    });
    // a belt that skips layers holds a slot in each one, which keeps an aisle open
    const gapLoad = layers.map(() => new Set());
    const links = layers.map(() => []);
    groups.forEach(g => g.inputs.forEach(p => {
      let a = node.get(p.from);
      const z = node.get(g.id);
      if (a.d >= z.d) return;
      for (let d = a.d + 1; d <= z.d; d++) {
        let next = z;
        if (d < z.d) {
          const id = `${p.from}@${d}`;
          next = node.get(id);
          if (!next) {
            next = { id, slot: true, near: [], d };
            node.set(id, next);
            layers[d].push(next);
          }
        }
        if (!links[d].some(l => l[0] === a && l[1] === next)) {
          links[d].push([a, next]);
          a.near.push(next); next.near.push(a);
        }
        gapLoad[d].add(p.from);
        a = next;
      }
    }));
    return { layers, links, gapLoad: gapLoad.map(s => s.size) };
  }

  function linkCrossings(layers, links) {
    const at = new Map();
    layers.forEach(l => l.forEach((nd, i) => at.set(nd, i)));
    let n = 0;
    links.forEach(ls => {
      for (let i = 0; i < ls.length; i++) for (let j = i + 1; j < ls.length; j++) {
        if ((at.get(ls[i][0]) - at.get(ls[j][0])) * (at.get(ls[i][1]) - at.get(ls[j][1])) < 0) n++;
      }
    });
    return n;
  }

  function bestOrder(layers, links) {
    const rand = rng(7);
    let best = null, bestN = Infinity;
    for (let attempt = 0; attempt < 24 && bestN > 0; attempt++) {
      const cur = layers.map(l => {
        const c = [...l];
        if (attempt) for (let i = c.length - 1; i > 0; i--) {
          const j = Math.floor(rand() * (i + 1));
          [c[i], c[j]] = [c[j], c[i]];
        }
        return c;
      });
      for (let sweep = 0; sweep < 10; sweep++) {
        const at = new Map();
        cur.forEach(l => l.forEach((nd, i) => at.set(nd, i / Math.max(1, l.length - 1))));
        const down = sweep % 2 === 0;
        for (let k = 0; k < cur.length; k++) {
          const l = cur[down ? k : cur.length - 1 - k];
          const score = new Map(l.map(nd => {
            const ns = nd.near.filter(o => (down ? o.d < nd.d : o.d > nd.d));
            return [nd, ns.length ? ns.reduce((s, o) => s + at.get(o), 0) / ns.length : at.get(nd)];
          }));
          l.sort((a, b) => score.get(a) - score.get(b));
          l.forEach((nd, i) => at.set(nd, i / Math.max(1, l.length - 1)));
        }
        const n = linkCrossings(cur, links);
        if (n < bestN) { bestN = n; best = cur.map(l => [...l]); }
      }
    }
    return best || layers;
  }

  // Coordinates for a given order: each block as level with its neighbours as the
  // order and spacing allow (isotonic regression per column).
  function place(order, gapLoad, variants) {
    const shape = new Map();
    order.forEach(l => l.forEach(nd => shape.set(nd, nd.slot
      ? { h: 1, room: 1 }
      : (() => {
        const b = makeBlock(nd.group, variants.get(nd.id));
        // belts that can only enter from above or below need aisle space there
        const ends = b.machines.length > 1 ? b.buses.filter(x => !x.stub && x.options.length <= 2).length : 0;
        return { block: b, room: 2 + ends, h: b.box.y1 - b.box.y0 };
      })())));
    const mid = new Map();
    order.forEach(l => {
      let y = 0;
      l.forEach(nd => { mid.set(nd, y + shape.get(nd).h / 2); y += shape.get(nd).h + 4; });
      l.forEach(nd => mid.set(nd, mid.get(nd) - y / 2));
    });
    for (let sweep = 0; sweep < 12; sweep++) {
      for (let k = 0; k < order.length; k++) {
        const l = order[sweep % 2 ? order.length - 1 - k : k];
        const offsets = [];
        let run = 0;
        l.forEach((nd, i) => {
          if (i) run += shape.get(l[i - 1]).h / 2 + shape.get(nd).h / 2 + shape.get(l[i - 1]).room + shape.get(nd).room;
          offsets.push(run);
        });
        const pools = [];
        l.forEach((nd, i) => {
          const want = nd.near.length ? nd.near.reduce((s, o) => s + mid.get(o), 0) / nd.near.length : mid.get(nd);
          pools.push({ sum: want - offsets[i], n: 1 });
          while (pools.length > 1) {
            const b = pools[pools.length - 1], a = pools[pools.length - 2];
            if (a.sum / a.n <= b.sum / b.n) break;
            pools.pop(); a.sum += b.sum; a.n += b.n;
          }
        });
        let i = 0;
        pools.forEach(p => { for (let c = 0; c < p.n; c++, i++) mid.set(l[i], p.sum / p.n + offsets[i]); });
      }
    }
    const blocks = [];
    let x = 0;
    order.forEach((l, d) => {
      if (d) x += 4 + gapLoad[d];
      const real = l.filter(nd => !nd.slot).map(nd => ({ nd, ...shape.get(nd) }));
      const width = Math.max(0, ...real.map(s => s.block.box.x1 - s.block.box.x0));
      let floor = -Infinity;
      real.forEach(({ nd, h, room, block: b }, i) => {
        if (i) floor += room;
        b.x = x + Math.floor((width - (b.box.x1 - b.box.x0)) / 2) - b.box.x0;
        b.y = Math.max(floor, Math.round(mid.get(nd) - h / 2)) - b.box.y0;
        floor = b.y + b.box.y1 + room;
        blocks.push(b);
      });
      x += width;
    });
    return blocks;
  }

  function buildNets(blocks) {
    const byId = new Map(blocks.map(b => [b.id, b]));
    const nets = new Map();
    blocks.forEach(b => b.group.inputs.forEach(p => {
      const src = byId.get(p.from);
      if (!nets.has(p.from)) {
        nets.set(p.from, { item: p.item, sinks: [],
          src: { block: src, bus: src.buses.findIndex(x => x.role === 'out' && x.item === p.item) } });
      }
      nets.get(p.from).sinks.push({ block: b, rate: p.rate,
        bus: b.buses.findIndex(x => x.role === 'in' && x.item === p.item) });
    }));
    return [...nets.values()];
  }

  function draw(blocks, passes, stats) {
    const nets = buildNets(blocks);
    const routed = routeNets(blocks, nets, passes, stats);
    const drawn = assemble(blocks, nets, routed);
    stats.steps += drawn.belts.length ** 2 / 100; // checking for crossings costs time too
    return { blocks, ...drawn, cost: routed.cost, failed: routed.failed };
  }

  function score(r) {
    const x0 = Math.min(...r.blocks.map(b => b.x + b.box.x0)), x1 = Math.max(...r.blocks.map(b => b.x + b.box.x1));
    const y0 = Math.min(...r.blocks.map(b => b.y + b.box.y0)), y1 = Math.max(...r.blocks.map(b => b.y + b.box.y1));
    // crossings first, then belt length and turns, then a shape that fits a wide canvas
    return r.cost + COST.cross * r.crossings.length + 2 * Math.max((x1 - x0) / 1.65, y1 - y0);
  }

  // groups: [{ id, count, inputs: [{ item, from, rate }], outs: [{ item, rate, stub }] }]
  // Returns block positions and shapes; pass them to route() to get the belts.
  function solve(groups) {
    const { layers, links, gapLoad } = arrange(groups);
    const stats = { steps: 0 };
    let order = bestOrder(layers, links);
    let variants = new Map(groups.map(g => [g.id,
      g.count > 5 ? { cols: 2, center: 'in', wrap: 'S', rev: false } : { cols: 1, rev: false }]));
    const evaluate = (o, v) => score(draw(place(o, gapLoad, v), 0, stats));
    let best = evaluate(order, variants);

    // hill climb: reorder a column or reshape a block, keep whatever routes better
    const moves = [];
    groups.forEach(g => variantsOf(g).forEach(v => moves.push({ id: g.id, v })));
    order.forEach((l, d) => l.forEach((_, i) => l.forEach((__, j) => {
      if (i !== j && Math.abs(i - j) <= 3) moves.push({ d, i, j });
    })));
    const rand = rng(11);
    for (let round = 0, improved = true; improved && round < 6; round++) {
      improved = false;
      for (let i = moves.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [moves[i], moves[j]] = [moves[j], moves[i]];
      }
      for (const mv of moves) {
        if (stats.steps > SEARCH_BUDGET) break;
        let o = order, v = variants;
        if (mv.v) v = new Map(variants).set(mv.id, mv.v);
        else {
          o = order.map(l => [...l]);
          o[mv.d].splice(mv.j, 0, o[mv.d].splice(mv.i, 1)[0]);
        }
        const s = evaluate(o, v);
        if (s < best - 1e-6) { best = s; order = o; variants = v; improved = true; }
      }
    }

    // nudge blocks up or down to straighten belts that only just miss lining up
    const placed = place(order, gapLoad, variants);
    const overlaps = b => placed.some(o => o !== b &&
      o.x + o.box.x0 <= b.x + b.box.x1 && o.x + o.box.x1 >= b.x + b.box.x0 &&
      o.y + o.box.y0 - 3 <= b.y + b.box.y1 && o.y + o.box.y1 + 3 >= b.y + b.box.y0);
    const limit = stats.steps + SEARCH_BUDGET / 2;
    let now = score(draw(placed, 1, stats));
    for (let round = 0, improved = true; improved && round < 4; round++) {
      improved = false;
      for (const b of placed) {
        for (const dy of [1, -1, 2, -2, 4, -4]) {
          if (stats.steps > limit) return placed;
          b.y += dy;
          const s = overlaps(b) ? Infinity : score(draw(placed, 1, stats));
          if (s < now - 1e-6) { now = s; improved = true; } else b.y -= dy;
        }
      }
    }
    return placed;
  }

  // positions: { [group id]: { x, y } } in cells, for blocks the user has dragged
  function route(placed, positions = {}) {
    const blocks = placed.map(b => ({ ...b, ...(positions[b.id] || {}) }));
    return draw(blocks, 3, { steps: 0 });
  }

  return { CELL, solve, route };
})();

if (typeof module !== 'undefined') module.exports = FlowLayout;
