'use strict';
// Satisfactory Planner — personal production-chain planner (Satisfactory 1.1 data)

const D = window.GAME_DATA;

// ---------- indexes ----------
const itemByClass = {};
D.items.forEach(i => { itemByClass[i.className] = i; });
const itemName = c => (itemByClass[c] ? itemByClass[c].name : c);

const recipesByProduct = {};
D.recipes.forEach(r => r.products.forEach(p => {
  (recipesByProduct[p.item] = recipesByProduct[p.item] || []).push(r);
}));

const rawClasses = new Set(D.rawResources.map(r => r.className));
const rawByClass = {};
D.rawResources.forEach(r => { rawByClass[r.className] = r; });

const FLUID_ITEMS = new Set(D.items.filter(i => i.fluid).map(i => i.className));
const unitOf = c => (FLUID_ITEMS.has(c) ? 'm³/min' : '/min');

const hasFactoryRecipe = c => (recipesByProduct[c] || []).some(r => r.building);

function defaultRecipe(itemClass) {
  const list = recipesByProduct[itemClass] || [];
  const nonPack = list.filter(r => r.building && r.building !== 'Packager');
  // Dedicated producers first (item is the recipe's primary product), base before
  // alternates; packaging/unpackaging recipes are logistics-only and auto-selecting
  // them would create repack loops or byproduct-sized nonsense.
  const primary = nonPack.filter(r => r.products[0] && r.products[0].item === itemClass);
  return primary.find(r => !r.alt) || primary[0]
    || nonPack.find(r => !r.alt) || nonPack[0]
    || list.find(r => !r.alt && r.building) || list.find(r => r.building) || null;
}

// ---------- state ----------
let state = {
  planName: 'Untitled',
  requests: [],            // {itemClass, rate, recipeClass|null}
  overrides: {},           // pathKey -> recipeClass
  beltStd: 0,              // 0 = auto (smallest belt that fits); 1-6 = standard Mk tier
};
let selectedItem = null;
let activeTab = 'chain';

const $ = id => document.getElementById(id);

// ---------- formatting ----------
function fmt(n) {
  if (!isFinite(n)) return '∞';
  const a = Math.abs(n);
  let s;
  if (a === 0) s = '0';
  else if (a < 10) s = (Math.round(n * 100) / 100).toString();
  else if (a < 1000) s = (Math.round(n * 10) / 10).toString();
  else s = Math.round(n).toString();
  return s;
}
const fmtMachines = n => `${fmt(n)} (${Math.ceil(n)})`;
function fmtPower(mw) {
  if (mw === 0) return '0 MW';
  return `${fmt(mw)} MW`;
}

// ---------- tree building ----------
const MAX_DEPTH = 30;

function buildNode(itemClass, rate, path) {
  const pathKey = path.join('>');
  const node = { itemClass, rate, path, pathKey };
  const over = state.overrides[pathKey];
  let recipe = null;
  if (over) recipe = D.recipes.find(r => r.className === over) || null;
  if (!recipe) recipe = defaultRecipe(itemClass);
  node.recipe = recipe;

  if (!recipe || !recipe.building) {
    node.kind = hasFactoryRecipe(itemClass) ? 'no-recipe' : 'handcraft';
    return node;
  }
  if (path.includes(itemClass)) { node.kind = 'loop'; return node; }
  if (path.length >= MAX_DEPTH) { node.kind = 'depth'; return node; }

  node.kind = 'factory';
  const primary = recipe.products.find(p => p.item === itemClass) || recipe.products[0];
  const craftsPerMin = 60 / recipe.dur;                 // per machine
  node.craftsPerMin = craftsPerMin;
  node.machines = rate / (primary.amount * craftsPerMin);
  node.totalCrafts = node.machines * craftsPerMin;
  node.power = recipe.power != null ? node.machines * recipe.power : 0;
  node.powerRange = recipe.powerRange || null;
  node.building = recipe.building;

  node.ingredients = recipe.ingredients.map(ing => ({
    itemClass: ing.item, amount: ing.amount, rate: ing.amount * node.totalCrafts,
  }));
  node.byproducts = recipe.products
    .filter(p => p.item !== itemClass)
    .map(p => ({ itemClass: p.item, amount: p.amount, rate: p.amount * node.totalCrafts }));

  node.children = node.ingredients
    .filter(ing => !rawClasses.has(ing.itemClass))
    .map(ing => buildNode(ing.itemClass, ing.rate, path.concat(itemClass)));
  return node;
}

function buildPlan() {
  return state.requests.map(req => buildNode(req.itemClass, req.rate, []));
}

// ---------- aggregation ----------
function aggregate(trees) {
  const agg = {
    produced: {}, consumed: {}, machines: {}, power: 0, rawDemand: {},
    machineCount: 0, machinesByItem: {}, powerByItem: {},
  };
  const add = (o, k, v) => { o[k] = (o[k] || 0) + v; };
  (function walk(nodes) {
    nodes.forEach(n => {
      if (n.kind !== 'factory') return;
      const recipe = n.recipe;
      const primary = recipe.products.find(p => p.item === n.itemClass) || recipe.products[0];
      add(agg.produced, n.itemClass, primary.amount * n.totalCrafts);
      n.byproducts.forEach(b => add(agg.produced, b.itemClass, b.rate));
      n.ingredients.forEach(ing => {
        add(agg.consumed, ing.itemClass, ing.rate);
        if (rawClasses.has(ing.itemClass)) add(agg.rawDemand, ing.itemClass, ing.rate);
      });
      add(agg.machines, n.building, n.machines);
      agg.power += n.power;
      agg.machineCount += Math.ceil(n.machines);
      (agg.machinesByItem[n.itemClass] = agg.machinesByItem[n.itemClass] || {})[n.building] =
        (agg.machinesByItem[n.itemClass][n.building] || 0) + n.machines;
      agg.powerByItem[n.itemClass] = (agg.powerByItem[n.itemClass] || 0) + n.power;
      walk(n.children);
    });
  })(trees);
  return agg;
}

// ---------- rendering ----------
function renderItems() {
  const q = $('itemSearch').value.trim().toLowerCase();
  const rank = i => {
    const n = i.name.toLowerCase();
    const exact = n === q ? 0 : 1;
    const packaged = n.startsWith('packaged ') ? 2 : 1;
    const factory = hasFactoryRecipe(i.className) ? 0 : 1;
    return [exact, packaged, factory];
  };
  const list = D.items
    .filter(i => !q || i.name.toLowerCase().includes(q))
    .sort((a, b) => {
      const ra = rank(a), rb = rank(b);
      for (let k = 0; k < 3; k++) if (ra[k] !== rb[k]) return ra[k] - rb[k];
      return a.name.localeCompare(b.name);
    })
    .slice(0, 200);
  $('itemList').innerHTML = list.map(i => {
    const r = defaultRecipe(i.className);
    const b = r && r.building ? r.building : 'handcraft';
    const cls = 'itemRow' + (selectedItem === i.className ? ' sel' : '') + (hasFactoryRecipe(i.className) ? '' : ' handcraft');
    return `<div class="${cls}" data-c="${i.className}"><span>${i.name}</span><span class="b">${b}</span></div>`;
  }).join('') || '<div class="itemRow muted">No matching items</div>';
}

function selectItem(className) {
  selectedItem = className;
  renderItems();
  const fac = hasFactoryRecipe(className);
  $('rateRow').classList.toggle('show', fac);
  $('rateUnit').textContent = unitOf(className);
  $('itemWarning').textContent = fac ? '' :
    `${itemName(className)} has no factory recipe — it can only be crafted by hand or bought from FICSIT, so it can't be planned.`;
  if (fac) $('rateInput').focus();
}

function renderRequests() {
  const el = $('reqList');
  if (!state.requests.length) {
    el.innerHTML = '<span class="muted small">Nothing yet — pick an item above.</span>';
    return;
  }
  el.innerHTML = state.requests.map((r, i) => `
    <div class="reqRow">
      <span><strong>${itemName(r.itemClass)}</strong> <span class="muted">${fmt(r.rate)} ${unitOf(r.itemClass)}</span></span>
      <button class="rm" data-i="${i}" title="Remove">✕</button>
    </div>`).join('');
  el.querySelectorAll('.rm').forEach(btn => btn.onclick = () => {
    state.requests.splice(+btn.dataset.i, 1);
    state.overrides = {};
    renderAll();
  });
}

function recipeOptions(node) {
  const list = (recipesByProduct[node.itemClass] || []).filter(r => r.building);
  if (!list.length) return '';
  const sorted = [...list].sort((a, b) => {
    const pa = a.products[0] && a.products[0].item === node.itemClass ? 0 : 1;
    const pb = b.products[0] && b.products[0].item === node.itemClass ? 0 : 1;
    const ka = (a.building === 'Packager' ? 2 : 0) + pa + (a.alt ? 1 : 0);
    const kb = (b.building === 'Packager' ? 2 : 0) + pb + (b.alt ? 1 : 0);
    return ka - kb || a.name.localeCompare(b.name);
  });
  return sorted.map(r => {
    const sel = r.className === node.recipe.className ? ' selected' : '';
    const tag = r.alt ? ' [ALT]' : '';
    return `<option value="${r.className}"${sel}>${r.name}${tag} — ${r.building}</option>`;
  }).join('');
}

function nodeHtml(n) {
  if (n.kind === 'factory') {
    const powerTxt = n.powerRange
      ? `${fmtPower(n.power)} avg (${fmt(n.powerRange[0])}–${fmt(n.powerRange[1])})`
      : fmtPower(n.power);
    const altBadge = n.recipe.alt ? '<span class="badge alt">ALT</span>' : '';
    const ings = n.ingredients.map(ing => {
      const cls = rawClasses.has(ing.itemClass) ? 'ing raw' : 'ing';
      return `<div class="${cls}">← ${itemName(ing.itemClass)} <strong>${fmt(ing.rate)}</strong> ${unitOf(ing.itemClass)}
        <span class="muted">(${fmt(ing.amount)} per craft)</span></div>`;
    }).join('');
    const bys = n.byproducts.map(b =>
      `<div class="ing by">+ ${itemName(b.itemClass)} <strong>${fmt(b.rate)}</strong> ${unitOf(b.itemClass)} <span class="muted">(byproduct)</span></div>`).join('');
    const kids = n.children.length
      ? `<div class="children">${n.children.map(nodeHtml).join('')}</div>` : '';
    const loopNote = n.children.some(c => c.kind === 'loop' || c.kind === 'depth')
      ? '<div class="note warn">Cycle/depth limit hit — chain truncated.</div>' : '';
    return `<div class="node">
      <div class="node-head">
        <span class="name">${itemName(n.itemClass)}</span>
        <span class="badge rate">${fmt(n.rate)} ${unitOf(n.itemClass)}</span>
        <span class="badge">${fmtMachines(n.machines)} × ${n.building}</span>
        <span class="badge power">${powerTxt}</span>
        ${altBadge}
        <select class="recipeSel" data-path="${n.pathKey}">${recipeOptions(n)}</select>
      </div>
      ${ings}${bys}${loopNote}${kids}
    </div>`;
  }
  if (n.kind === 'handcraft' || n.kind === 'no-recipe') {
    return `<div class="node handcraft">
      <div class="node-head"><span class="name">${itemName(n.itemClass)}</span>
      <span class="badge rate">${fmt(n.rate)} ${unitOf(n.itemClass)}</span>
      <span class="badge">no factory recipe</span></div>
      <div class="note">Must be hand-crafted or sourced elsewhere (e.g. ${n.kind === 'no-recipe' ? 'recipe not available in factory buildings' : 'buildable/handcraft item'}).</div>
    </div>`;
  }
  return `<div class="node handcraft"><div class="node-head"><span class="name">${itemName(n.itemClass)}</span>
    <span class="badge rate">${fmt(n.rate)} ${unitOf(n.itemClass)}</span></div>
    <div class="note warn">Truncated (${n.kind}).</div></div>`;
}

function rawNodeHtml(itemClass, rate) {
  const raw = rawByClass[itemClass];
  const nodeType = raw ? raw.nodeType : null;
  const fluidName = D.fluidRawTypes[nodeType];
  let rows = '';
  if (fluidName) {
    const ex = D.fluidExtractors.find(e => e.name === fluidName);
    const counts = ex.purity
      ? { impure: Math.ceil(rate / (ex.rate * 0.5)), normal: Math.ceil(rate / ex.rate), pure: Math.ceil(rate / (ex.rate * 2)) }
      : { impure: null, normal: Math.ceil(rate / ex.rate), pure: null };
    rows = `<table><tr><th>Extractor</th><th class="num">Impure node</th><th class="num">Normal node</th><th class="num">Pure node</th><th class="num">Power</th></tr>
      <tr><td>${ex.name} (${fmt(ex.rate)} ${unitOf(itemClass)} normal)</td>
      <td class="num">${counts.impure == null ? '—' : fmtMachines(counts.impure)}</td>
      <td class="num">${fmtMachines(counts.normal)}</td>
      <td class="num">${counts.pure == null ? '—' : fmtMachines(counts.pure)}</td>
      <td class="num">${fmtPower(ex.power * counts.normal)}</td></tr></table>`;
    if (ex.note) rows += `<div class="note">${ex.note}</div>`;
  } else {
    rows = `<table><tr><th>Miner</th><th class="num">Impure node</th><th class="num">Normal node</th><th class="num">Pure node</th><th class="num">Power (normal)</th></tr>` +
      D.miners.map(m => {
        const c = p => Math.ceil(rate / (m.rate * p));
        return `<tr><td>${m.name} (${fmt(m.rate)} ${unitOf(itemClass)} normal)</td>
          <td class="num">${fmtMachines(c(0.5))}</td><td class="num">${fmtMachines(c(1))}</td>
          <td class="num">${fmtMachines(c(2))}</td><td class="num">${fmtPower(m.power * c(1))}</td></tr>`;
      }).join('') + '</table>' +
      '<div class="note">Counts assume 100% clock. Purity multiplies node output ×0.5 / ×1 / ×2.</div>';
  }
  return `<div class="node raw">
    <div class="node-head"><span class="name">${itemName(itemClass)}</span>
    <span class="badge rate">${fmt(rate)} ${unitOf(itemClass)} needed</span></div>
    ${rows}</div>`;
}

function renderChain() {
  const trees = buildPlan();
  const el = $('viewChain');
  if (!trees.length) {
    el.innerHTML = '<div class="muted">Add a production request to see the factory breakdown.</div>';
    return;
  }
  el.innerHTML = trees.map(t => {
    const head = `<h2 style="color:var(--accent)">${itemName(t.itemClass)} → ${fmt(t.rate)} ${unitOf(t.itemClass)}</h2>`;
    return head + nodeHtml(t);
  }).join('');
  el.querySelectorAll('select.recipeSel').forEach(sel => {
    sel.onchange = () => {
      state.overrides[sel.dataset.path] = sel.value;
      renderAll();
    };
  });
}

function renderSummary() {
  const trees = buildPlan();
  const agg = aggregate(trees);
  const el = $('viewSummary');
  if (!trees.length) { el.innerHTML = '<div class="muted">Nothing to summarize yet.</div>'; return; }

  const items = new Set([...Object.keys(agg.produced), ...Object.keys(agg.consumed)]);
  const rows = [...items].map(c => {
    const produced = agg.produced[c] || 0;
    const consumed = agg.consumed[c] || 0;
    const m = agg.machinesByItem[c] || {};
    const machineBits = Object.entries(m).map(([b, v]) => `${fmt(v)} ${b}`).join(', ');
    const net = produced - consumed;
    const power = agg.powerByItem[c] || 0;
    return `<tr>
      <td>${itemName(c)}${rawClasses.has(c) ? ' <span class="muted small">(raw)</span>' : ''}</td>
      <td class="num">${produced ? fmt(produced) + ' ' + unitOf(c) : '—'}</td>
      <td class="num">${consumed ? fmt(consumed) + ' ' + unitOf(c) : '—'}</td>
      <td class="num ${net < -1e-9 ? 'warn' : ''}">${fmt(net)}</td>
      <td class="num">${machineBits || '—'}</td>
      <td class="num">${power ? fmtPower(power) : '—'}</td></tr>`;
  }).join('');

  el.innerHTML = `<div class="card"><h2>Factory summary</h2>
    <table>
      <tr><th>Item</th><th class="num">Produced</th><th class="num">Consumed</th><th class="num">Net</th><th>Machines</th><th class="num">Power</th></tr>
      ${rows}
      <tr class="total"><td>Total</td><td></td><td></td><td></td>
        <td class="num">${agg.machineCount} machines</td><td class="num">${fmtPower(agg.power)}</td></tr>
    </table>
    <div class="note">Machine counts are exact (fractional); the total uses rounded-up machine counts.
    Variable-power buildings (Particle Accelerator, Converter, Quantum Encoder) use average power.</div></div>`;
}

function renderRaw() {
  const trees = buildPlan();
  const agg = aggregate(trees);
  const el = $('viewRaw');
  const entries = Object.entries(agg.rawDemand);
  if (!entries.length) { el.innerHTML = '<div class="muted">No raw resources needed yet.</div>'; return; }
  el.innerHTML = entries.sort((a, b) => b[1] - a[1])
    .map(([c, rate]) => rawNodeHtml(c, rate)).join('') +
    '<div class="note">Extractor counts assume 100% clock and the shown node purity. Water Extractors sit on open water (no purity); oil uses nodes; nitrogen uses resource wells.</div>';
}

function renderAll() {
  renderRequests();
  renderChain();
  renderSummary();
  renderRaw();
  if (activeTab === 'flow') renderFlow();
}

// ---------- flowchart (DAG view) ----------
const FLOW = { W: 185, H: 58, COL: 270, ROW: 82, GAP: 24 };
let flowView = { x: 0, y: 0, k: 1 };
let flowGraph = null;

function recipeForPath(itemClass, pathKey) {
  const over = state.overrides[pathKey];
  if (over) {
    const r = D.recipes.find(x => x.className === over);
    if (r && r.products.some(p => p.item === itemClass)) return r;
  }
  return defaultRecipe(itemClass);
}

function buildDAG() {
  const nodes = new Map();
  const edges = [];
  const expanded = new Set();

  function ensure(itemClass) {
    let n = nodes.get(itemClass);
    if (!n) {
      n = { itemClass, recipe: null, demand: 0, request: 0, isRoot: false,
            machines: 0, totalCrafts: 0, power: 0 };
      nodes.set(itemClass, n);
    }
    return n;
  }

  function expand(itemClass, pathKey) {
    const n = ensure(itemClass);
    if (expanded.has(itemClass)) return n; // cycle-safe: expand each item once
    expanded.add(itemClass);
    if (rawClasses.has(itemClass)) return n; // raw resources are sources — extraction, not a recipe
    const recipe = recipeForPath(itemClass, pathKey);
    if (!recipe || !recipe.building) return n; // handcraft terminal
    n.recipe = recipe;
    recipe.ingredients.forEach(ing => {
      edges.push({ from: ing.item, to: itemClass, amount: ing.amount, kind: 'ingredient' });
      expand(ing.item, pathKey + '>' + itemClass);
    });
    recipe.products.forEach(p => {
      if (p.item !== itemClass) {
        edges.push({ from: itemClass, to: p.item, amount: p.amount, kind: 'byproduct' });
        expand(p.item, pathKey + '>' + itemClass);
      }
    });
    return n;
  }

  state.requests.forEach(req => {
    const n = ensure(req.itemClass);
    n.isRoot = true;
    n.request += req.rate;
    expand(req.itemClass, '');
  });

  // Fixed-point propagation with round-up (integer) machines: machines run at full
  // speed, output is rounded up, and the excess overflows as surplus. Consumption
  // grows slightly each level — iterate to the fixed point.
  for (let pass = 0; pass < 80; pass++) {
    let changed = false;
    // 1. integer machines/crafts from current demand
    nodes.forEach(n => {
      if (!n.recipe || !n.recipe.building) return;
      const primary = n.recipe.products.find(p => p.item === n.itemClass) || n.recipe.products[0];
      const cpm = 60 / n.recipe.dur;
      const exact = n.demand / (primary.amount * cpm);
      n.exactMachines = exact;
      n.machines = n.demand > 1e-9 ? Math.max(1, Math.ceil(exact - 1e-9)) : 0;
      // Round-up model: whole machines run at full speed, so output is rounded up
      // and the excess overflows as surplus — matches modular factory builds.
      n.totalCrafts = n.machines * cpm;
      n.output = primary.amount * n.totalCrafts;
      n.surplus = n.output - n.demand;
      n.power = (n.recipe.power || 0) * n.machines;
    });
    // 2. new demand = requests + what our consumers craft
    nodes.forEach(n => {
      let d = n.request;
      edges.forEach(e => {
        if (e.kind === 'ingredient' && e.from === n.itemClass) {
          const consumer = nodes.get(e.to);
          d += e.amount * ((consumer && consumer.totalCrafts) || 0);
        }
      });
      n._demand = d;
    });
    // 3. display rates: ingredient edges consume at the consumer's craft rate,
    //    byproduct edges are produced at the producer's craft rate
    edges.forEach(e => {
      const anchor = nodes.get(e.kind === 'ingredient' ? e.to : e.from);
      e.rate = e.amount * ((anchor && anchor.totalCrafts) || 0);
    });
    // 4. commit
    nodes.forEach(n => {
      if (Math.abs(n._demand - n.demand) > 1e-9) { n.demand = n._demand; changed = true; }
    });
    if (!changed) break;
  }

  return { nodes: [...nodes.values()], edges };
}

// ---------- belts & machine-level graph ----------
function beltFor(rate) {
  for (const b of D.belts) if (rate <= b.rate + 1e-9) return b;
  return null;
}
function beltLabel(rate) {
  // standard tier selected: show how many of that belt the run needs
  const std = state.beltStd;
  if (std) {
    const sb = D.belts.find(b => b.mk === std);
    if (sb) {
      const n = Math.max(1, Math.ceil(rate / sb.rate - 1e-9));
      return n > 1 ? '×' + n + ' ' + sb.name : sb.name;
    }
  }
  const b = beltFor(rate);
  if (b) return b.name;
  return '×' + Math.ceil(rate / 1200) + ' Mk.6';
}

// Which extractor produces a raw resource, and at what rate
function extractorFor(n) {
  const raw = rawByClass[n.itemClass];
  const fluidName = raw && D.fluidRawTypes[raw.nodeType];
  if (fluidName) {
    const ex = D.fluidExtractors.find(e => e.name === fluidName);
    return { rate: ex.rate, label: ex.name, power: ex.power || 0 };
  }
  // flowchart defaults to Miner Mk.2 (reference-planner style) — half the boxes
  const mk = D.miners[1] || D.miners[0];
  return { rate: mk.rate, label: mk.name || 'Miner Mk.2', power: mk.power };
}

// Expand the logical DAG into individual machines + conveyor-belt edges:
// one node per physical machine, one edge per belt segment. Consumer demand is
// filled greedily from producer machines in order, so e.g. a 60/min miner belt
// feeds two 30/min smelters as two separate belt edges.
function buildMachineGraph() {
  const logical = buildDAG();
  const machines = [];
  const edges = [];
  let seq = 0;

  logical.nodes.forEach(n => {
    n.machineList = [];
    const add = (m) => { machines.push(m); n.machineList.push(m); };
    if (rawClasses.has(n.itemClass)) {
      const ex = extractorFor(n);
      const count = n.demand > 1e-9 ? Math.max(1, Math.ceil(n.demand / ex.rate - 1e-9)) : 0;
      for (let i = 0; i < count; i++) {
        add({ id: 'm' + seq, itemClass: n.itemClass, idx: i, count,
          rate: ex.rate, label: ex.label, power: ex.power, demand: n.demand,
          recipe: null, isRoot: n.isRoot, depth: 0, x: 0, y: 0, seq: seq++ });
      }
    } else if (n.recipe && n.recipe.building && n.machines > 0) {
      const per = n.output / n.machines;
      for (let i = 0; i < n.machines; i++) {
        add({ id: 'm' + seq, itemClass: n.itemClass, idx: i, count: n.machines,
          rate: per, label: n.recipe.building, power: n.recipe.power || 0, demand: n.demand,
          recipe: n.recipe, isRoot: n.isRoot, depth: 0, x: 0, y: 0, seq: seq++ });
      }
    } else if (n.demand > 1e-9) {
      // needed but not produced anywhere in this plan — source marker
      add({ id: 'm' + seq, itemClass: n.itemClass, idx: 0, count: 1,
        rate: 0, label: 'no factory recipe', power: 0, demand: n.demand,
        recipe: null, isRoot: n.isRoot, depth: 0, x: 0, y: 0, seq: seq++ });
    }
  });

  // ---- Belt streams with GLOBAL producer capacity ----
  // Each machine's output pool (per item) is shared across every stream it feeds,
  // so a machine is never double-booked and none is orphaned.
  const pools = new Map(); // 'machineId|itemClass' -> units/min still available
  machines.forEach(m => {
    if (rawClasses.has(m.itemClass)) { pools.set(m.id + '|' + m.itemClass, m.rate); return; }
    if (!m.recipe) return;
    pools.set(m.id + '|' + m.itemClass, m.rate);
    m.recipe.products.forEach(p => {
      if (p.item !== m.itemClass) pools.set(m.id + '|' + p.item, p.amount * (60 / m.recipe.dur) * (m.clock ?? 1));
    });
  });

  const streams = [];
  logical.edges.forEach(e => {
    const prod = logical.nodes.find(x => x.itemClass === e.from);
    const cons = logical.nodes.find(x => x.itemClass === e.to);
    if (!prod || !cons || !prod.machineList.length || !cons.machineList.length) return;
    if (!cons.recipe) return;
    if (e.kind === 'byproduct' && !prod.recipe) return;
    const consCpm = 60 / cons.recipe.dur;
    const item = e.kind === 'byproduct' ? cons.itemClass : prod.itemClass;
    const needs = cons.machineList.map(m => ({ m: m.id, draw: e.amount * consCpm * (m.clock ?? 1) }));
    const links = [];
    let ci = 0;
    prod.machineList.forEach(pm => {
      const key = pm.id + '|' + item;
      let cap = pools.get(key) || 0;
      if (cap <= 1e-9) return;
      while (cap > 1e-9) {
        while (ci < needs.length && needs[ci].draw <= 1e-9) ci++;
        if (ci >= needs.length) break;
        const give = Math.min(cap, needs[ci].draw);
        links.push({ prod: pm.id, cons: needs[ci].m, give });
        cap -= give;
        needs[ci].draw -= give;
      }
      pools.set(key, cap);
    });
    if (links.length) {
      streams.push({ kind: e.kind, links, prodItem: prod.itemClass, consItem: cons.itemClass });
    }
  });

  // Surplus: output a machine produces that never rejoins the line (root products
  // are the request itself, not surplus)
  const surplus = [];
  machines.forEach(m => {
    if (m.isRoot) return;
    if (!rawClasses.has(m.itemClass) && !m.recipe) return; // sink marker
    const left = pools.get(m.id + '|' + m.itemClass) || 0;
    if (left > 0.005) surplus.push({ m: m.id, amount: left });
  });

  // depth = longest belt chain from a raw source. The machine graph can contain
  // cycles (e.g. Quantum Encoder recipes produce Dark Matter Residue as a byproduct,
  // which feeds back into the ingredient chain that makes their inputs), so plain
  // longest-path relaxation runs away around the cycle. Condense strongly connected
  // components (Tarjan) and run longest-path on the condensation instead. Acyclic
  // graphs are unaffected (every SCC is a singleton).
  const adj = new Map(machines.map(m => [m.id, []]));
  streams.forEach(st => st.links.forEach(l => adj.get(l.prod).push(l.cons)));
  let tCounter = 0;
  const tIndex = new Map(), tLow = new Map(), onStack = new Set();
  const compOf = new Map(), comps = [], tStack = [];
  const strongConnect = (v) => {
    tIndex.set(v, tCounter); tLow.set(v, tCounter); tCounter++;
    tStack.push(v); onStack.add(v);
    for (const w of adj.get(v)) {
      if (!tIndex.has(w)) { strongConnect(w); tLow.set(v, Math.min(tLow.get(v), tLow.get(w))); }
      else if (onStack.has(w)) { tLow.set(v, Math.min(tLow.get(v), tIndex.get(w))); }
    }
    if (tLow.get(v) === tIndex.get(v)) {
      const comp = [];
      let w;
      do { w = tStack.pop(); onStack.delete(w); compOf.set(w, comps.length); comp.push(w); } while (w !== v);
      comps.push(comp);
    }
  };
  machines.forEach(m => { if (!tIndex.has(m.id)) strongConnect(m.id); });
  // condensation (always a DAG): comp -> set of comps
  const compAdj = comps.map(() => new Set());
  streams.forEach(st => st.links.forEach(l => {
    const a = compOf.get(l.prod), b = compOf.get(l.cons);
    if (a !== b) compAdj[a].add(b);
  }));
  // longest path over the condensation (Kahn topological order)
  const indeg = comps.map(() => 0);
  compAdj.forEach((set, ci) => set.forEach(cj => indeg[cj]++));
  const queue = comps.map((_, ci) => ci).filter(ci => indeg[ci] === 0);
  const compDepth = comps.map(() => 0);
  for (let qi = 0; qi < queue.length; qi++) {
    const ci = queue[qi];
    compAdj[ci].forEach(cj => {
      if (compDepth[cj] < compDepth[ci] + 1) compDepth[cj] = compDepth[ci] + 1;
      if (--indeg[cj] === 0) queue.push(cj);
    });
  }
  machines.forEach(m => { m.depth = compDepth[compOf.get(m.id)]; });

  return { machines, streams, surplus };
}

const MH = { W: 178, H: 46, COL: 290, GAP: 26 };

function machineLayout(graph) {
  const { machines, streams } = graph;
  const byId = new Map(machines.map(m => [m.id, m]));
  const layers = new Map();
  machines.forEach(m => {
    if (!layers.has(m.depth)) layers.set(m.depth, []);
    layers.get(m.depth).push(m);
  });
  const maxD = Math.max(0, ...[...layers.keys()]);
  const neigh = new Map(machines.map(m => [m.id, []]));
  streams.forEach(st => {
    st.links.forEach(l => {
      neigh.get(l.prod).push(byId.get(l.cons));
      neigh.get(l.cons).push(byId.get(l.prod));
    });
  });

  // order each layer: group machines by item, order groups by their producers'
  // average y, keep each item's machines together
  for (let d = 0; d <= maxD; d++) {
    const layer = layers.get(d) || [];
    if (!layer.length) continue;
    const groups = new Map();
    layer.forEach(m => {
      if (!groups.has(m.itemClass)) groups.set(m.itemClass, []);
      groups.get(m.itemClass).push(m);
    });
    const glist = [...groups.values()];
    glist.forEach(ms => {
      ms.sort((a, b) => a.seq - b.seq);
      const ps = ms.flatMap(m => neigh.get(m.id).filter(p => p.depth < d));
      ms.bary = ps.length ? ps.reduce((s, p) => s + p.y, 0) / ps.length : -1e9 + ms[0].seq;
    });
    glist.sort((a, b) => (a.bary - b.bary) || a[0].itemClass.localeCompare(b[0].itemClass));
    let cursor = 0;
    glist.forEach(ms => ms.forEach(m => { m.y = cursor; cursor += MH.H + MH.GAP; }));
  }

  // relax: pull machines toward the mean y of their belt neighbors, keep gaps
  for (let pass = 0; pass < 6; pass++) {
    for (let d = 0; d <= maxD; d++) {
      const layer = layers.get(d) || [];
      if (!layer.length) continue;
      const shift = layer.reduce((s, m) => {
        const ns = neigh.get(m.id);
        return s + (ns.length ? ns.reduce((t, p) => t + p.y, 0) / ns.length - m.y : 0);
      }, 0) / layer.length;
      layer.forEach(m => { m.y += shift; });
      layer.sort((a, b) => a.y - b.y);
      for (let i = 1; i < layer.length; i++) {
        const need = layer[i - 1].y + MH.H + MH.GAP;
        if (layer[i].y < need) layer[i].y = need;
      }
    }
  }
  machines.forEach(m => { m.x = m.depth * MH.COL; });
  return graph;
}

function flowNodeClass(n) {
  if (n.isRoot) return 'fnode root';
  if (rawClasses.has(n.itemClass)) return 'fnode raw';
  if (!n.recipe || !n.recipe.building) return 'fnode term';
  return 'fnode';
}

function renderFlow() {
  const svg = $('flowSvg');
  $('flowDetail').style.display = 'none';
  if (!state.requests.length) { svg.innerHTML = ''; flowGraph = null; return; }
  flowGraph = machineLayout(buildMachineGraph());
  const { machines, streams, surplus } = flowGraph;
  const byId = new Map(machines.map(m => [m.id, m]));

  // Pipe-style elbow runs: out horizontally, turn inside the column gap, turn into
  // the target. Parallel belts stagger their vertical runs so they don't overlap.
  const segs = [];
  streams.forEach(st => {
    const unit = unitOf(st.kind === 'ingredient' ? st.prodItem : st.consItem);
    st.links.forEach(l => {
      const a = byId.get(l.prod), b = byId.get(l.cons);
      segs.push({
        hl: `${l.prod} ${l.cons}`, p: l.prod, c: l.cons,
        x1: a.x + MH.W, y1: a.y + MH.H / 2,
        x2: b.x, y2: b.y + MH.H / 2,
        give: l.give, unit, by: st.kind === 'byproduct',
      });
    });
  });
  const gapCount = new Map(), gapSeen = new Map();
  segs.forEach(s => {
    s.gap = Math.round((s.x1 + s.x2) / 2);
    gapCount.set(s.gap, (gapCount.get(s.gap) || 0) + 1);
  });
  const span = Math.min(90, MH.COL - MH.W - 24);
  segs.forEach(s => {
    const cnt = gapCount.get(s.gap);
    const i = gapSeen.get(s.gap) || 0;
    gapSeen.set(s.gap, i + 1);
    const step = cnt > 1 ? span / cnt : 0;
    s.mx = s.gap - span / 2 + step * (i + 0.5);
  });

  const segHtml = segs.map(s => {
    const cls = 'fedge' + (s.by ? ' by' : '');
    const d = `M${s.x1},${s.y1} L${s.mx},${s.y1} L${s.mx},${s.y2} L${s.x2},${s.y2}`;
    const ly = (s.y1 === s.y2 ? s.y1 - 6 : (s.y1 + s.y2) / 2) - 5;
    return `<g class="fseg" data-hl="${s.hl}">` +
      `<path class="${cls}" d="${d}"/>` +
      `<text class="felabel" x="${s.mx}" y="${ly}" text-anchor="middle">${fmt(s.give)} ${s.unit} · ${beltLabel(s.give)}</text></g>`;
  });

  // Splitter/merger glyphs on machine ports carrying more than one belt
  const outDeg = new Map(), inDeg = new Map();
  segs.forEach(s => {
    outDeg.set(s.p, (outDeg.get(s.p) || 0) + 1);
    inDeg.set(s.c, (inDeg.get(s.c) || 0) + 1);
  });
  const glyphHtml = machines.map(m => {
    const cy = m.y + MH.H / 2;
    let g = '';
    if ((outDeg.get(m.id) || 0) > 1) {
      g += `<rect class="fglyph" x="${m.x + MH.W - 2}" y="${cy - 6}" width="12" height="12" rx="2"><title>Splitter → ${outDeg.get(m.id)} belts</title></rect>`;
    }
    if ((inDeg.get(m.id) || 0) > 1) {
      g += `<rect class="fglyph" x="${m.x - 10}" y="${cy - 6}" width="12" height="12" rx="2"><title>Merger ← ${inDeg.get(m.id)} belts</title></rect>`;
    }
    return g;
  }).join('');

  // Surplus stubs: output that never rejoins the line (dashed, always labeled)
  surplus.forEach(sp => {
    const m = byId.get(sp.m);
    const y = m.y + MH.H / 2, x1 = m.x + MH.W;
    segHtml.push(`<g class="fseg" data-hl="${sp.m}">` +
      `<path class="fedge surplus" d="M${x1},${y} L${x1 + 28},${y}"/>` +
      `<circle class="fsurplus" cx="${x1 + 33}" cy="${y}" r="4"/>` +
      `<text class="felabel surplus" x="${x1 + 33}" y="${y - 9}" text-anchor="middle">+${fmt(sp.amount)} surplus</text></g>`);
  });

  const nodeHtml = machines.map(machineBox).join('');
  svg.innerHTML = `<g id="flowRoot">${segHtml.join('')}${glyphHtml}${nodeHtml}</g>`;
  flowFit();
  wireFlow(svg);
}

// one box = one physical machine
function machineBox(m) {
  const name = itemName(m.itemClass);
  const short = name.length > 20 ? name.slice(0, 19) + '…' : name;
  const unit = unitOf(m.itemClass);
  const l1 = `${short}${m.count > 1 ? ' #' + (m.idx + 1) : ''}${m.isRoot ? ' ▶' : ''}`;
  let l2;
  if (m.rate > 0) {
    const pw = m.power * (m.clock ?? 1);
    l2 = `${m.label} · ${fmt(m.rate)} ${unit}${pw ? ' · ' + fmtPower(pw) : ''}`;
    if ((m.clock ?? 1) < 0.995) l2 += ` · ${Math.round((m.clock ?? 1) * 100)}%`;
  } else if (m.label === 'no factory recipe') {
    l2 = `${fmt(m.demand)} ${unit} needed · source elsewhere`;
  } else {
    l2 = `${fmt(m.demand)} ${unit} needed`;
  }
  if (l2.length > 44) l2 = l2.slice(0, 43) + '…';
  return `<g class="${flowNodeClass(m)}" data-m="${m.id}" transform="translate(${m.x},${m.y})">
    <rect width="${MH.W}" height="${MH.H}" rx="8"/>
    <text x="10" y="18">${l1}</text>
    <text class="sub" x="10" y="36">${l2}</text>
  </g>`;
}

function flowBBox() {
  const ms = flowGraph.machines;
  return {
    minX: Math.min(...ms.map(m => m.x)), minY: Math.min(...ms.map(m => m.y)),
    maxX: Math.max(...ms.map(m => m.x)) + MH.W, maxY: Math.max(...ms.map(m => m.y)) + MH.H,
  };
}

function flowFit() {
  if (!flowGraph) return;
  const svg = $('flowSvg');
  const rect = svg.getBoundingClientRect();
  const bb = flowBBox();
  const bw = bb.maxX - bb.minX, bh = bb.maxY - bb.minY;
  if (!rect.width || !bw || !bh) return;
  const k = Math.min(1.2, Math.min(rect.width / bw, rect.height / bh) * 0.95);
  // keep it readable: below ~45% the user pans/zooms instead of squinting
  flowView.k = Math.max(0.45, k);
  flowView.x = (rect.width - bw * flowView.k) / 2 - bb.minX * flowView.k;
  flowView.y = (rect.height - bh * flowView.k) / 2 - bb.minY * flowView.k;
  applyFlowView();
}

function applyFlowView() {
  const g = $('flowRoot');
  if (g) g.setAttribute('transform',
    `translate(${flowView.x},${flowView.y}) scale(${flowView.k})`);
}

let flowWired = false;
function wireFlow(svg) {
  if (!flowWired) {
    flowWired = true;
    let panning = null;
    svg.addEventListener('mousedown', e => {
      if (e.target.closest('.fnode')) return;
      panning = { x: e.clientX, y: e.clientY, vx: flowView.x, vy: flowView.y };
      svg.classList.add('panning');
      e.preventDefault();
    });
    window.addEventListener('mousemove', e => {
      if (!panning) return;
      flowView.x = panning.vx + (e.clientX - panning.x);
      flowView.y = panning.vy + (e.clientY - panning.y);
      applyFlowView();
    });
    window.addEventListener('mouseup', () => { panning = null; svg.classList.remove('panning'); });
    svg.addEventListener('wheel', e => {
      e.preventDefault();
      const rect = svg.getBoundingClientRect();
      const cx = e.clientX - rect.left, cy = e.clientY - rect.top;
      const k2 = Math.min(3, Math.max(0.15, flowView.k * Math.exp(-e.deltaY * 0.0012)));
      // keep the graph point under the cursor fixed
      flowView.x = cx - (cx - flowView.x) * (k2 / flowView.k);
      flowView.y = cy - (cy - flowView.y) * (k2 / flowView.k);
      flowView.k = k2;
      applyFlowView();
    }, { passive: false });
    $('flowZoomIn').onclick = () => {
      const rect = svg.getBoundingClientRect();
      const cx = rect.width / 2, cy = rect.height / 2;
      const k2 = Math.min(3, flowView.k * 1.25);
      flowView.x = cx - (cx - flowView.x) * (k2 / flowView.k);
      flowView.y = cy - (cy - flowView.y) * (k2 / flowView.k);
      flowView.k = k2;
      applyFlowView();
    };
    $('flowZoomOut').onclick = () => {
      const rect = svg.getBoundingClientRect();
      const cx = rect.width / 2, cy = rect.height / 2;
      const k2 = Math.max(0.15, flowView.k / 1.25);
      flowView.x = cx - (cx - flowView.x) * (k2 / flowView.k);
      flowView.y = cy - (cy - flowView.y) * (k2 / flowView.k);
      flowView.k = k2;
      applyFlowView();
    };
    $('flowFit').onclick = flowFit;
    $('allLabels').onchange = e => $('flowSvg').classList.toggle('allabels', e.target.checked);
    $('beltStd').onchange = e => {
      state.beltStd = parseInt(e.target.value, 10) || 0;
      if (activeTab === 'flow') renderFlow();
    };
  }
  // machine nodes are recreated each render — re-attach their listeners
  const root = $('flowRoot');
  root.querySelectorAll('.fnode').forEach(g => {
    const id = g.dataset.m;
    g.addEventListener('mouseenter', () => {
      g.classList.add('hl');
      root.classList.add('hovering');
      // light up every belt run touching this machine (rates appear on them)
      root.querySelectorAll(`.fseg[data-hl~="${id}"]`).forEach(s => s.classList.add('hl'));
    });
    g.addEventListener('mouseleave', () => {
      root.classList.remove('hovering');
      root.querySelectorAll('.fnode.hl').forEach(el => el.classList.remove('hl'));
      root.querySelectorAll('.fseg.hl').forEach(el => el.classList.remove('hl'));
    });
    g.addEventListener('click', () => showFlowDetail(id));
  });
}

function showFlowDetail(mid) {
  const m = flowGraph.machines.find(x => x.id === mid);
  if (!m) return;
  const el = $('flowDetail');
  const name = itemName(m.itemClass);
  let html = `<strong>${name}${m.count > 1 ? ' #' + (m.idx + 1) : ''}</strong> <span class="x" id="flowDetailX">✕</span><br>`;
  if (m.recipe) {
    const r = m.recipe;
    const clk = m.clock ?? 1;
    html += `${r.name}${r.alt ? ' <span class="warn">[ALT]</span>' : ''} — ${r.building}, ${fmt(r.dur)}s<br>`;
    html += `This machine: ${fmt(m.rate)} ${unitOf(m.itemClass)}${m.power ? ' · ' + fmtPower(m.power * clk) : ''}${clk < 0.995 ? ` · ${Math.round(clk * 100)}% clock` : ''} · ${m.count} of this machine in the plan<br>`;
    html += '<span class="muted">Inputs: ' + r.ingredients.map(i =>
      `${fmt(i.amount)} ${itemName(i.item)}`).join(', ') + '</span><br>';
    html += '<span class="muted">Outputs: ' + r.products.map(p =>
      `${fmt(p.amount)} ${itemName(p.item)}`).join(', ') + '</span>';
  } else if (rawClasses.has(m.itemClass)) {
    const clk = m.clock ?? 1;
    html += `${m.label} · ${fmt(m.rate)} ${unitOf(m.itemClass)}${m.power ? ' · ' + fmtPower(m.power * clk) : ''}${clk < 0.995 ? ` · ${Math.round(clk * 100)}% clock` : ''}<br>`;
    html += `<span class="muted">${m.count} × this machine · plan demand ${fmt(m.demand)} ${unitOf(m.itemClass)}/min</span>`;
  } else {
    html += `${fmt(m.demand)} ${unitOf(m.itemClass)} needed — no factory recipe in this plan.`;
  }
  const inN = flowGraph.streams.reduce((s, st) => s + st.links.filter(l => l.cons === mid).length, 0);
  const outN = flowGraph.streams.reduce((s, st) => s + st.links.filter(l => l.prod === mid).length, 0);
  html += `<br><span class="muted">Belt runs in: ${inN} · out: ${outN}</span>`;
  el.innerHTML = html;
  el.style.display = 'block';
  $('flowDetailX').onclick = () => { el.style.display = 'none'; };
}

// ---------- tabs ----------
function setTab(tab) {
  activeTab = tab;
  $('tabChain').classList.toggle('on', tab === 'chain');
  $('tabFlow').classList.toggle('on', tab === 'flow');
  $('tabSummary').classList.toggle('on', tab === 'summary');
  $('tabRaw').classList.toggle('on', tab === 'raw');
  $('viewChain').style.display = tab === 'chain' ? '' : 'none';
  $('viewFlow').style.display = tab === 'flow' ? '' : 'none';
  $('viewSummary').style.display = tab === 'summary' ? '' : 'none';
  $('viewRaw').style.display = tab === 'raw' ? '' : 'none';
  if (tab === 'chain') renderChain();
  if (tab === 'flow') renderFlow();
  if (tab === 'summary') renderSummary();
  if (tab === 'raw') renderRaw();
}
$('tabChain').onclick = () => setTab('chain');
$('tabFlow').onclick = () => setTab('flow');
$('tabSummary').onclick = () => setTab('summary');
$('tabRaw').onclick = () => setTab('raw');

// ---------- item picker ----------
$('itemSearch').addEventListener('input', renderItems);
$('itemList').addEventListener('click', e => {
  const row = e.target.closest('.itemRow');
  if (row && row.dataset.c) selectItem(row.dataset.c);
});
$('addReqBtn').onclick = () => {
  if (!selectedItem) return;
  const rate = parseFloat($('rateInput').value);
  if (!(rate > 0)) { toast('Enter a rate greater than 0'); return; }
  state.requests.push({ itemClass: selectedItem, rate, recipeClass: null });
  state.overrides = {};
  renderAll();
  toast(`Added ${itemName(selectedItem)} @ ${fmt(rate)} ${unitOf(selectedItem)}`);
};
$('rateInput').addEventListener('keydown', e => { if (e.key === 'Enter') $('addReqBtn').click(); });

// ---------- persistence ----------
const LS_KEY = '***';
function loadPlans() {
  try { return JSON.parse(localStorage.getItem(LS_KEY)) || {}; } catch { return {}; }
}
function savePlans(plans) { localStorage.setItem(LS_KEY, JSON.stringify(plans)); }

function refreshPlanUI() {
  const plans = loadPlans();
  const names = Object.keys(plans).sort();
  $('planSelect').innerHTML = '<option value="">Load plan…</option>' +
    names.map(n => `<option value="${n.replace(/"/g, '&quot;')}">${n}</option>`).join('');
  $('plansList').innerHTML = names.length
    ? names.map(n => `<div class="reqRow" data-n="${n.replace(/"/g, '&quot;')}">
        <span>${n}</span><span class="muted small">${new Date(plans[n].savedAt).toLocaleDateString()}</span></div>`).join('')
    : '<span class="muted small">No saved plans.</span>';
  $('plansList').querySelectorAll('.reqRow').forEach(row => row.onclick = () => {
    $('planSelect').value = row.dataset.n;
    loadPlan(row.dataset.n);
  });
}

function savePlan() {
  const name = $('planName').value.trim() || 'Untitled';
  const plans = loadPlans();
  plans[name] = { requests: state.requests, overrides: state.overrides, beltStd: state.beltStd, savedAt: Date.now() };
  savePlans(plans);
  state.planName = name;
  refreshPlanUI();
  toast(`Saved plan "${name}"`);
}

function loadPlan(name) {
  const plans = loadPlans();
  const p = plans[name];
  if (!p) return;
  state.requests = p.requests || [];
  state.overrides = p.overrides || {};
  state.beltStd = p.beltStd || 0;
  $('beltStd').value = String(state.beltStd);
  $('planName').value = name;
  state.planName = name;
  renderAll();
  toast(`Loaded plan "${name}"`);
}

$('saveBtn').onclick = savePlan;
$('planSelect').onchange = e => { if (e.target.value) loadPlan(e.target.value); };
$('deletePlanBtn').onclick = () => {
  const name = $('planSelect').value;
  if (!name) { toast('Select a plan to delete first'); return; }
  const plans = loadPlans();
  delete plans[name];
  savePlans(plans);
  refreshPlanUI();
  toast(`Deleted "${name}"`);
};
$('clearBtn').onclick = () => {
  state.requests = [];
  state.overrides = {};
  renderAll();
};

$('exportBtn').onclick = () => {
  const blob = new Blob([JSON.stringify({
    app: 'satisfactory-planner', version: 1, gameVersion: D.gameVersion,
    planName: state.planName, requests: state.requests, overrides: state.overrides, beltStd: state.beltStd,
  }, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${(state.planName || 'plan').replace(/[^\w\- ]/g, '')}.satplanner.json`;
  a.click();
  URL.revokeObjectURL(a.href);
};
$('importBtn').onclick = () => $('importFile').click();
$('importFile').onchange = e => {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const j = JSON.parse(reader.result);
      if (!Array.isArray(j.requests)) throw new Error('bad file');
      state.requests = j.requests;
      state.overrides = j.overrides || {};
      state.beltStd = j.beltStd || 0;
      $('beltStd').value = String(state.beltStd);
      $('planName').value = j.planName || 'Imported';
      state.planName = j.planName || 'Imported';
      renderAll();
      toast('Plan imported');
    } catch { toast('Import failed — not a valid plan file'); }
  };
  reader.readAsText(file);
  e.target.value = '';
};

// ---------- toast ----------
let toastTimer = null;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.style.display = 'block';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.style.display = 'none'; }, 2500);
}

// ---------- init ----------
$('dataVersion').textContent = D.gameVersion;
$('planName').value = state.planName;
renderItems();
renderAll();
refreshPlanUI();