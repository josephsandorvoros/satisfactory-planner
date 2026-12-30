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
  nodePositions: {},       // machineId -> {x,y} manual layout overrides (drag boxes)
};
let selectedItem = null;
let activeTab = 'chain';
let powerGenSel = 1;   // index into D.powerGenerators (0=Biomass, 1=Coal, 2=Fuel, 3=Nuclear)
let powerFuelSel = 0;  // index into the selected generator's fuel list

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
      state.nodePositions = {};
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

// ---------- power planning ----------
// Raw-extraction power at the flowchart defaults (Miner Mk.2, standard extractors,
// normal nodes), added to crafting power for the factory's total draw.
function rawExtractionPower(rawDemand) {
  let pw = 0;
  for (const c of Object.keys(rawDemand)) {
    const raw = rawByClass[c];
    const fluidName = raw && D.fluidRawTypes[raw.nodeType];
    const rate = rawDemand[c];
    if (fluidName) {
      const ex = D.fluidExtractors.find(e => e.name === fluidName);
      if (ex) pw += Math.ceil(rate / ex.rate) * (ex.power || 0);
    } else {
      const mk = D.miners[1] || D.miners[0];
      pw += Math.ceil(rate / mk.rate) * mk.power;
    }
  }
  return pw;
}

function renderPower() {
  const el = $('viewPower');
  const gens = D.powerGenerators || [];
  if (!gens.length) { el.innerHTML = '<div class="muted">No generator data available.</div>'; return; }
  const agg = aggregate(buildPlan());
  const craftPower = agg.power;
  const extractPower = rawExtractionPower(agg.rawDemand);
  const demand = craftPower + extractPower;

  const gi = Math.min(powerGenSel, gens.length - 1);
  const gen = gens[gi];
  const fi = Math.min(powerFuelSel, gen.fuels.length - 1);
  const fuel = gen.fuels[fi];

  const units = demand > 0 ? Math.ceil(demand / gen.mw) : 0;
  const fuelTotal = units * fuel.rate;
  const waterTotal = units * gen.water;
  const waterExt = waterTotal > 0 ? Math.ceil(waterTotal / 120) : 0;
  const rawSolid = rawClasses.has(fuel.cls) && !fuel.fluid;
  const minerCount = rawSolid && fuelTotal > 0 ? Math.ceil(fuelTotal / 120) : 0;

  const genOpts = gens.map((g, i) =>
    `<option value="${i}"${i === gi ? ' selected' : ''}>${g.name} &mdash; ${fmt(g.mw)} MW</option>`).join('');
  const fuelOpts = gen.fuels.map((f, i) =>
    `<option value="${i}"${i === fi ? ' selected' : ''}>${f.name} &mdash; ${fmt(f.rate)} ${f.fluid ? 'm³' : 'items'}/min each</option>`).join('');

  const cmpRows = gens.map(g => {
    const df = g.fuels.find(f => f.default) || g.fuels[0];
    const u = demand > 0 ? Math.ceil(demand / g.mw) : 0;
    const ft = u * df.rate, wt = u * g.water;
    const we = wt > 0 ? Math.ceil(wt / 120) : 0;
    return `<tr>
      <td>${g.name}${g.throttles ? ' <span class="muted small">(throttles)</span>' : ''}</td>
      <td class="num">${fmt(g.mw)} MW</td>
      <td class="num">${demand > 0 ? u : '&mdash;'}</td>
      <td class="num">${demand > 0 ? `${fmt(ft)} ${df.name}/min` : '&mdash;'}</td>
      <td class="num">${wt > 0 ? `${fmt(wt)} m³/min` : '&mdash;'}</td>
      <td class="num">${we > 0 ? `${we} Water Ext.` : '&mdash;'}</td>
    </tr>`;
  }).join('');

  let detail = '';
  if (demand > 0) {
    detail = `<table>
      <tr><th>Generators needed</th><td class="num">${units} × ${gen.name}</td></tr>
      <tr><th>Fuel consumption</th><td class="num">${fmt(fuelTotal)} ${fuel.name}${fuel.fluid ? ' m³' : ''}/min</td></tr>
      ${gen.water > 0 ? `<tr><th>Water consumption</th><td class="num">${fmt(waterTotal)} m³/min &rarr; ${waterExt} Water Extractor${waterExt !== 1 ? 's' : ''} (120/min)</td></tr>` : ''}
      ${minerCount > 0 ? `<tr><th>Fuel mining</th><td class="num">${minerCount} × Miner Mk.2 (120/min) to mine ${fmt(fuelTotal)} ${fuel.name}/min</td></tr>` : ''}
    </table>`;
  }

  const notes = [];
  if (gen.throttles) notes.push('Biomass Burner throttles its burn rate to match demand, so the count covers the load but burners can run below full output.');
  if (fuel.fluid) notes.push(`${fuel.name} is a refined fluid &mdash; plan its refinery/extraction chain in the Production chain tab.`);
  else if (!rawSolid) notes.push(`${fuel.name} is crafted, not mined &mdash; plan its production chain in the Production chain tab.`);
  notes.push('Total draw = crafting machines + miners/extractors (Miner Mk.2, standard extractors, normal nodes); Resource Well pressurizers (150 MW each) are not counted.');

  el.innerHTML = `
    <div class="card"><h2>Power demand</h2>
      <div>${demand > 0
        ? `Factory draws <b>${fmtPower(demand)}</b> &mdash; ${fmtPower(craftPower)} crafting + ${fmtPower(extractPower)} extraction. Size generation to cover it.`
        : 'Add production requests and the factory&rsquo;s total draw appears here. Generators feed the grid; your machines draw from it.'}</div>
    </div>
    <div class="card"><h2>Generator plan</h2>
      <div style="display:flex; gap:16px; flex-wrap:wrap; margin-bottom:10px;">
        <label>Generator<br><select id="powerGenSel">${genOpts}</select></label>
        <label>Fuel<br><select id="powerFuelSel">${fuelOpts}</select></label>
      </div>
      ${detail || '<div class="muted">No power demand yet &mdash; add a production request to size generators.</div>'}
      <div class="note">${notes.join(' ')}</div>
    </div>
    <div class="card"><h2>All generators <span class="muted small">(default fuel)</span></h2>
      <table>
        <tr><th>Generator</th><th class="num">Each</th><th class="num">Needed</th><th class="num">Fuel total</th><th class="num">Water total</th><th class="num">Water Ext.</th></tr>
        ${cmpRows}
      </table>
      <div class="note">Geothermal Generators (50&ndash;600 MW, geology-dependent) and Alien Power Augmenters (500 MW, fuelless) aren&rsquo;t fuel-planned. Coal and Nuclear generators also draw water.</div>
    </div>`;

  $('powerGenSel').onchange = e => { powerGenSel = +e.target.value; powerFuelSel = 0; renderPower(); };
  $('powerFuelSel').onchange = e => { powerFuelSel = +e.target.value; renderPower(); };
}

function renderAll() {
  renderRequests();
  renderChain();
  renderSummary();
  renderRaw();
  if (activeTab === 'flow') renderFlow();
  if (activeTab === 'power') renderPower();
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
const ROUT = { W: 48, H: 30 }; // splitter/merger routing node size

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

function renderFlow(refit = true) {
  const svg = $('flowSvg');
  $('flowDetail').style.display = 'none';
  if (!state.requests.length) { svg.innerHTML = ''; flowGraph = null; return; }
  flowGraph = machineLayout(buildMachineGraph());
  // Manual layout: dragged node positions (keyed by machine id) override auto-layout
  if (state.nodePositions && Object.keys(state.nodePositions).length) {
    flowGraph.machines.forEach(m => {
      const p = state.nodePositions[m.id];
      if (p && isFinite(p.x) && isFinite(p.y)) { m.x = p.x; m.y = p.y; }
    });
  }
  const { machines, streams, surplus } = flowGraph;
  const byId = new Map(machines.map(m => [m.id, m]));

  // Splitter/merger routing nodes with build capacity: one splitter fans out to at
  // most 3 belts and one merger takes at most 3 — the machine keeps a single belt
  // in and out, and a port carrying more cascades extra routers. machine -> top
  // splitter -> sub-splitters -> consumers (≤3 out each); producers -> first-level
  // mergers -> top merger -> machine (≤3 in each). Positions persist with the plan
  // (nodePositions), keyed by router id ('S:<m>', 'S:<m>#1', 'G:<m>', …).
  const RW = ROUT.W, RH = ROUT.H, RCG = 6; // router size + stack clearance
  const outLinks = new Map(), inLinks = new Map();
  streams.forEach(st => st.links.forEach(l => {
    if (!outLinks.has(l.prod)) outLinks.set(l.prod, []);
    outLinks.get(l.prod).push(l);
    if (!inLinks.has(l.cons)) inLinks.set(l.cons, []);
    inLinks.get(l.cons).push(l);
  }));

  // Output distribution tree: a splitter with n > 3 consumers keeps 3-f direct and
  // passes f belts to sub-splitters (f = ceil((n-3)/2), capped at 3, recursing for
  // very large ports). n = 6 -> top(1 direct) + sub(3) + sub(2).
  const splitTree = links => {
    if (links.length <= 3) return { direct: links, children: [] };
    const f = Math.min(3, Math.ceil((links.length - 3) / 2));
    const res = links.slice(3 - f);
    const per = Math.ceil(res.length / f);
    const children = [];
    for (let i = 0; i < f; i++) {
      const chunk = res.slice(i * per, Math.min(res.length, (i + 1) * per));
      if (chunk.length) children.push(splitTree(chunk));
    }
    return { direct: links.slice(0, 3 - f), children };
  };
  // Input merge tree: each merger takes at most 3 belts and levels stack up until a
  // single belt remains — 6 -> A(3) + B(3) -> C(A,B) -> machine, like the real build.
  const mergeTree = links => {
    if (links.length <= 3) return { leaves: links };
    const k = Math.min(3, Math.ceil(links.length / 3));
    const per = Math.ceil(links.length / k);
    const children = [];
    for (let i = 0; i < k; i++) {
      const chunk = links.slice(i * per, Math.min(links.length, (i + 1) * per));
      if (chunk.length) children.push(mergeTree(chunk));
    }
    return { children };
  };

  const routers = [];
  const routerById = new Map();
  const addRouter = r => { routers.push(r); routerById.set(r.id, r); return r; };
  const posOf = id => {
    const p = state.nodePositions[id];
    return p && isFinite(p.x) && isFinite(p.y) ? p : null;
  };
  const passSegs = [], upSegs = []; // router-to-router belts, built after placement

  machines.forEach(m => {
    const ol = outLinks.get(m.id) || [], il = inLinks.get(m.id) || [];
    if (ol.length > 1) {
      const root = addRouter({ id: 'S:' + m.id, type: 'split', machineId: m.id, m, parent: null });
      let cnt = 0;
      const grow = (node, parent) => {
        node.total = node.direct.reduce((t, l) => t + l.give, 0);
        node.direct.forEach(l => { l.exitFrom = parent.id; });
        node.children.forEach(ch => {
          const r = addRouter({ id: `S:${m.id}#${++cnt}`, type: 'split', machineId: m.id, m, parent });
          grow(ch, r);
          node.total += ch.total;
          r.total = ch.total;
          passSegs.push({ a: parent, b: r });
        });
      };
      grow(splitTree(ol), root);
    }
    if (il.length > 1) {
      const root = addRouter({ id: 'G:' + m.id, type: 'merge', machineId: m.id, m, parent: null });
      let cnt = 0;
      const grow = (node, parent) => {
        if (node.leaves) {
          node.leaves.forEach(l => { l.enterTo = parent.id; });
          node.total = node.leaves.reduce((t, l) => t + l.give, 0);
        } else {
          node.total = 0;
          node.children.forEach(ch => {
            const r = addRouter({ id: `G:${m.id}#${++cnt}`, type: 'merge', machineId: m.id, m, parent });
            grow(ch, r);
            node.total += ch.total;
            upSegs.push({ a: r, b: parent });
          });
        }
      };
      grow(mergeTree(il), root);
    }
  });

  // Placement: top routers sit at the machine port; sub-routers stack above/below
  // their parent in the same corridor band with 6px clearance, greedily taking the
  // first free slot so cascade nodes never overlap each other or port routers.
  const bands = { split: [], merge: [] };
  const findSlot = (anchorY, band) => {
    const step = RH + RCG;
    const hit = y => band.some(o => y < o.bot + RCG && o.top < y + RH + RCG);
    for (let d = 1; d <= 40; d++) {
      const up = anchorY - d * step, down = anchorY + d * step;
      if (!hit(up)) return up;
      if (!hit(down)) return down;
    }
    // Dense corridor: walk past the grid until a free slot appears (never collide)
    let y = anchorY + 40 * step;
    while (hit(y)) y += step;
    return y;
  };
  machines.forEach(m => {
    const rs = routerById.get('S:' + m.id), rm = routerById.get('G:' + m.id);
    if (rs) {
      const p = posOf(rs.id);
      rs.x = p ? p.x : m.x + MH.W + 5;
      rs.y = p ? p.y : m.y + MH.H / 2 - RH / 2;
      bands.split.push({ top: rs.y, bot: rs.y + RH });
    }
    if (rm) {
      const p = posOf(rm.id);
      rm.x = p ? p.x : m.x - RW - 5;
      rm.y = p ? p.y : m.y + MH.H / 2 - RH / 2;
      bands.merge.push({ top: rm.y, bot: rm.y + RH });
    }
  });
  routers.forEach(r => {
    if (!r.parent) return;
    const band = r.type === 'split' ? bands.split : bands.merge;
    const p = posOf(r.id);
    r.x = r.parent.x;
    r.y = p ? p.y : findSlot(r.parent.y, band);
    band.push({ top: r.y, bot: r.y + RH });
  });
  flowGraph.routers = routers;

  // Belt runs: consumer/producer belts elbow from the router that owns them (or the
  // machine port when there is no router); router-to-router pass belts are short
  // vertical runs carrying the subtree total.
  const segs = [];
  streams.forEach(st => {
    const unit = unitOf(st.kind === 'ingredient' ? st.prodItem : st.consItem);
    st.links.forEach(l => {
      const o = l.exitFrom ? routerById.get(l.exitFrom) : null;
      const e = l.enterTo ? routerById.get(l.enterTo) : null;
      const pm = byId.get(l.prod), cm = byId.get(l.cons);
      const hl = [l.prod, l.cons];
      if (o) hl.push(o.id);
      if (e) hl.push(e.id);
      segs.push({
        hl: hl.join(' '), p: l.prod, c: l.cons,
        x1: o ? o.x + RW : pm.x + MH.W, y1: o ? o.y + RH / 2 : pm.y + MH.H / 2,
        x2: e ? e.x : cm.x, y2: e ? e.y + RH / 2 : cm.y + MH.H / 2,
        give: l.give, unit, by: st.kind === 'byproduct',
        sh: o ? o.id : 'o:' + l.prod,
        th: e ? e.id : 'i:' + l.cons,
      });
    });
  });
  passSegs.forEach(({ a, b }) => {
    const down = b.y > a.y;
    segs.push({
      hl: [a.machineId, a.id, b.id].join(' '), p: a.machineId, c: b.id,
      x1: a.x + RW / 2, y1: down ? a.y + RH : a.y,
      x2: b.x + RW / 2, y2: down ? b.y : b.y + RH,
      give: b.total, unit: unitOf(a.m.itemClass), by: false, vr: true,
      sh: a.id, th: b.id,
    });
  });
  upSegs.forEach(({ a, b }) => {
    const down = b.y > a.y;
    segs.push({
      hl: [a.machineId, a.id, b.id].join(' '), p: a.id, c: b.id,
      x1: a.x + RW / 2, y1: down ? a.y + RH : a.y,
      x2: b.x + RW / 2, y2: down ? b.y : b.y + RH,
      give: a.total, unit: unitOf(a.m.itemClass), by: false, vr: true,
      sh: a.id, th: b.id,
    });
  });
  // Trunk belts: machine -> top splitter carries the machine's total output;
  // top merger -> machine carries the machine's total input — one belt each.
  routers.forEach(r => {
    if (r.parent) return;
    const m = r.m;
    if (r.type === 'split') {
      const tot = (outLinks.get(m.id) || []).reduce((t, l) => t + l.give, 0);
      segs.push({ hl: `${m.id} ${r.id}`, p: m.id, c: r.id,
        x1: m.x + MH.W, y1: m.y + MH.H / 2, x2: r.x, y2: r.y + RH / 2,
        give: tot, unit: unitOf(m.itemClass), by: false, sh: 'o:' + m.id, th: r.id });
    } else {
      const tot = (inLinks.get(m.id) || []).reduce((t, l) => t + l.give, 0);
      segs.push({ hl: `${r.id} ${m.id}`, p: r.id, c: m.id,
        x1: r.x + RW, y1: r.y + RH / 2, x2: m.x, y2: m.y + MH.H / 2,
        give: tot, unit: unitOf(m.itemClass), by: false, sh: r.id, th: 'i:' + m.id });
    }
  });

  flowGraph.segs = segs; // belt runs, for hover tooling and tests

  // Fan belts across their port edges — one slice per belt, ordered by where the
  // belt goes — so parallel runs leave at distinct heights instead of stacking
  // collinearly at splitters, mergers and multi-belt machine ports.
  const fanGeom = key => {
    if (key[0] === 'S' || key[0] === 'G') {
      const r = routerById.get(key);
      return r ? { x: key[0] === 'S' ? r.x + RW : r.x, y: r.y, h: RH } : null;
    }
    const m = byId.get(key.slice(2));
    return m ? { x: key[0] === 'o' ? m.x + MH.W : m.x, y: m.y, h: MH.H } : null;
  };
  const groupFan = (keySel, setY, farY) => {
    const groups = new Map();
    segs.forEach((s, idx) => {
      if (s.vr) return; // vertical pass belts keep their fixed endpoints
      const k = keySel(s);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(idx);
    });
    groups.forEach((idxs, k) => {
      if (idxs.length < 2) return;
      const g = fanGeom(k);
      if (!g) return;
      idxs.sort((a, b) => farY(segs[a]) - farY(segs[b]));
      const n = idxs.length;
      idxs.forEach((idx, i) => { setY(segs[idx], g.y + (i + 0.5) * g.h / n); });
    });
  };
  groupFan(s => s.sh, (s, y) => { s.y1 = y; }, s => s.y2);
  groupFan(s => s.th, (s, y) => { s.y2 = y; }, s => s.y1);

  // Stagger vertical runs inside each corridor. The span shrinks for short
  // corridors (splitter -> next column) so runs stay out of machine/router boxes.
  const gapCount = new Map(), gapSeen = new Map(), gapSpan = new Map();
  segs.forEach(s => {
    if (s.vr) { s.mx = s.x1; return; } // vertical pass belt: stays straight
    s.gap = Math.round((s.x1 + s.x2) / 2);
    gapCount.set(s.gap, (gapCount.get(s.gap) || 0) + 1);
    const w = Math.abs(s.x2 - s.x1);
    gapSpan.set(s.gap, Math.min(gapSpan.get(s.gap) ?? Infinity, w));
  });
  const MAXSPAN = Math.min(90, MH.COL - MH.W - 24);
  segs.forEach(s => {
    if (s.vr) return;
    const cnt = gapCount.get(s.gap);
    const i = gapSeen.get(s.gap) || 0;
    gapSeen.set(s.gap, i + 1);
    const span = Math.max(0, Math.min(MAXSPAN, gapSpan.get(s.gap) - 10));
    const step = cnt > 1 ? span / cnt : 0;
    s.mx = s.gap - span / 2 + step * (i + 0.5);
  });
  // Separate vertical runs whose stagger buckets (from different gaps) collided
  const byMx = [...segs].filter(s => !s.vr).sort((a, b) => a.mx - b.mx);
  for (let i = 1; i < byMx.length; i++) {
    const a = byMx[i - 1], b = byMx[i];
    if (b.mx - a.mx < 2.5) {
      const aT = Math.min(a.y1, a.y2), aB = Math.max(a.y1, a.y2);
      const bT = Math.min(b.y1, b.y2), bB = Math.max(b.y1, b.y2);
      if (aT < bB && bT < aB) b.mx += 2.5 - (b.mx - a.mx);
    }
  }

  // Circuit-diagram hops: where a vertical run crosses another belt's horizontal
  // run, the vertical one gets a little semicircle bend marking "passes over".
  const HR = 4.5;
  const polys = segs.map(s => s.y1 === s.y2
    ? [[s.x1, s.y1], [s.x2, s.y2]]
    : [[s.x1, s.y1], [s.mx, s.y1], [s.mx, s.y2], [s.x2, s.y2]]);
  const segX = (p1, p2, p3, p4) => {
    const d1x = p2[0] - p1[0], d1y = p2[1] - p1[1];
    const d2x = p4[0] - p3[0], d2y = p4[1] - p3[1];
    const den = d1x * d2y - d1y * d2x;
    if (Math.abs(den) < 1e-9) return null;
    const ex = p3[0] - p1[0], ey = p3[1] - p1[1];
    const t = (ex * d2y - ey * d2x) / den;
    const u = (ex * d1y - ey * d1x) / den;
    if (t < 0.03 || t > 0.97 || u < 0.03 || u > 0.97) return null;
    return [p1[0] + t * d1x, p1[1] + t * d1y];
  };
  const hops = segs.map(() => []);
  for (let i = 0; i < segs.length; i++) {
    for (let j = i + 1; j < segs.length; j++) {
      const A = polys[i], B = polys[j];
      for (let a = 0; a < A.length - 1; a++) {
        for (let b = 0; b < B.length - 1; b++) {
          const pt = segX(A[a], A[a + 1], B[b], B[b + 1]);
          if (!pt) continue;
          const aV = A[a][0] === A[a + 1][0];
          const bV = B[b][0] === B[b + 1][0];
          if (aV && !bV) hops[i].push({ seg: a, y: pt[1] });
          else if (bV && !aV) hops[j].push({ seg: b, y: pt[1] });
        }
      }
    }
  }
  const hopPathD = (s, hs) => {
    if (s.y1 === s.y2) return `M${s.x1},${s.y1} L${s.x2},${s.y2}`;
    const down = s.y2 > s.y1;
    const list = (hs || []).filter(h => h.seg === 1).sort((p, q) => down ? p.y - q.y : q.y - p.y);
    let d = `M${s.x1},${s.y1} L${s.mx},${s.y1}`;
    let cur = s.y1;
    list.forEach(h => {
      if (Math.abs(h.y - cur) < 2 * HR + 1.5) return; // too close to the previous hop
      const pre = h.y - HR * (down ? 1 : -1);
      const post = h.y + HR * (down ? 1 : -1);
      d += ` L${s.mx},${pre}`;
      d += ` A${HR},${HR} 0 0,${down ? 1 : 0} ${s.mx},${post}`;
      cur = post;
    });
    d += ` L${s.mx},${s.y2} L${s.x2},${s.y2}`;
    return d;
  };

  const segHtml = segs.map((s, i) => {
    const cls = 'fedge' + (s.by ? ' by' : '');
    const d = hopPathD(s, hops[i]);
    const ly = (s.y1 === s.y2 ? s.y1 - 6 : (s.y1 + s.y2) / 2) - 5;
    return `<g class="fseg" data-hl="${s.hl}">` +
      `<path class="${cls}" d="${d}"/>` +
      `<text class="felabel" x="${s.mx}" y="${ly}" text-anchor="middle">${fmt(s.give)} ${s.unit} · ${beltLabel(s.give)}</text></g>`;
  });

  // Draggable splitter/merger routing nodes
  const routerHtml = routers.map(r => {
    const label = r.type === 'split' ? 'Splitter' : 'Merger';
    return `<g class="fnode router ${r.type}" data-m="${r.id}" transform="translate(${r.x},${r.y})">
      <rect width="${RW}" height="${RH}" rx="6"/>
      <text x="${RW / 2}" y="${RH / 2 + 4}" text-anchor="middle">${label}</text>
    </g>`;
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
  svg.innerHTML = `<g id="flowRoot">${segHtml.join('')}${routerHtml}${nodeHtml}</g>`;
  if (refit) flowFit(); else applyFlowView();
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
  const rs = flowGraph.routers || [];
  const xs = ms.map(m => m.x).concat(rs.map(r => r.x));
  const ys = ms.map(m => m.y).concat(rs.map(r => r.y));
  return {
    minX: Math.min(...xs), minY: Math.min(...ys),
    maxX: Math.max(...ms.map(m => m.x + MH.W), ...rs.map(r => r.x + ROUT.W)),
    maxY: Math.max(...ms.map(m => m.y + MH.H), ...rs.map(r => r.y + ROUT.H)),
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

// ---------- manual node dragging ----------
let flowDrag = null;   // {id, startX, startY, startCX, startCY, moved}
let flowDragRaf = null;
function flowNodeById(id) {
  if (!flowGraph) return null;
  return flowGraph.machines.find(x => x.id === id) ||
         (flowGraph.routers || []).find(r => r.id === id) || null;
}
function startFlowDrag(e, id) {
  if (e.button !== 0 || !flowGraph) return;
  const m = flowNodeById(id);
  if (!m) return;
  e.preventDefault();
  flowDrag = { id, startX: m.x, startY: m.y, startCX: e.clientX, startCY: e.clientY, moved: false };
}
function flowDragMove(e) {
  if (!flowDrag || !flowGraph) return;
  const m = flowNodeById(flowDrag.id);
  if (!m) { flowDrag = null; return; }
  const k = flowView.k || 1;
  const dx = (e.clientX - flowDrag.startCX) / k;
  const dy = (e.clientY - flowDrag.startCY) / k;
  if (!flowDrag.moved && Math.abs(dx) < 3 && Math.abs(dy) < 3) return; // a click, not a drag
  flowDrag.moved = true;
  state.nodePositions[flowDrag.id] = { x: flowDrag.startX + dx, y: flowDrag.startY + dy };
  if (!flowDragRaf) {
    flowDragRaf = requestAnimationFrame(() => { flowDragRaf = null; renderFlow(false); });
  }
}
function flowDragEnd() {
  if (!flowDrag) return;
  const moved = flowDrag.moved;
  flowDrag = null;
  if (flowDragRaf) { cancelAnimationFrame(flowDragRaf); flowDragRaf = null; }
  if (moved) renderFlow(false);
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
    window.addEventListener('mousemove', flowDragMove);
    window.addEventListener('mouseup', flowDragEnd);
    $('flowResetLayout').onclick = () => {
      state.nodePositions = {};
      renderFlow(true);
      toast('Layout reset to auto-arrange');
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
    g.addEventListener('mousedown', e => startFlowDrag(e, id));
    g.addEventListener('click', () => showFlowDetail(id));
  });
}

function showFlowDetail(mid) {
  const m = flowGraph.machines.find(x => x.id === mid);
  const r = (flowGraph.routers || []).find(x => x.id === mid);
  if (!m && !r) return;
  const el = $('flowDetail');
  if (r && !m) {
    const mm = flowGraph.machines.find(x => x.id === r.machineId);
    el.innerHTML = `<strong>${r.type === 'split' ? 'Splitter' : 'Merger'}</strong><br>` +
      `<span class="muted">Routing node for ${mm ? itemName(mm.itemClass) : 'this machine'} — drag to reposition; belts connect through it.</span>`;
    el.style.display = 'block';
    $('flowDetailX').onclick = () => { el.style.display = 'none'; };
    return;
  }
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
  $('tabPower').classList.toggle('on', tab === 'power');
  $('viewChain').style.display = tab === 'chain' ? '' : 'none';
  $('viewFlow').style.display = tab === 'flow' ? '' : 'none';
  $('viewSummary').style.display = tab === 'summary' ? '' : 'none';
  $('viewRaw').style.display = tab === 'raw' ? '' : 'none';
  $('viewPower').style.display = tab === 'power' ? '' : 'none';
  if (tab === 'chain') renderChain();
  if (tab === 'flow') renderFlow();
  if (tab === 'summary') renderSummary();
  if (tab === 'raw') renderRaw();
  if (tab === 'power') renderPower();
}
$('tabChain').onclick = () => setTab('chain');
$('tabFlow').onclick = () => setTab('flow');
$('tabSummary').onclick = () => setTab('summary');
$('tabRaw').onclick = () => setTab('raw');
$('tabPower').onclick = () => setTab('power');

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
  state.nodePositions = {};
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
  plans[name] = { requests: state.requests, overrides: state.overrides, beltStd: state.beltStd, nodePositions: state.nodePositions, savedAt: Date.now() };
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
  state.nodePositions = p.nodePositions || {};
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
  state.nodePositions = {};
  renderAll();
};

$('exportBtn').onclick = () => {
  const blob = new Blob([JSON.stringify({
    app: 'satisfactory-planner', version: 1, gameVersion: D.gameVersion,
    planName: state.planName, requests: state.requests, overrides: state.overrides, beltStd: state.beltStd,
    nodePositions: state.nodePositions,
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
      state.nodePositions = j.nodePositions || {};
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