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
  nodePositions: {},       // 'B:' + item -> {x,y} in grid cells, for blocks the user dragged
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

// One group per item in the plan: its machines, what they consume and what leaves.
// Requested items also get an "output" group so the finished line leads somewhere.
function buildFlowGroups() {
  const { nodes, edges } = buildDAG();
  const live = new Map(nodes.filter(n => n.demand > 1e-9).map(n => [n.itemClass, n]));
  const groups = [];
  live.forEach(n => {
    const g = { id: n.itemClass, itemClass: n.itemClass, recipe: null, isRoot: n.isRoot, demand: n.demand,
      count: 1, rate: 0, power: 0, label: 'no factory recipe', inputs: [], spare: 0,
      outs: [{ item: n.itemClass, rate: n.demand }] };
    if (rawClasses.has(n.itemClass)) {
      const ex = extractorFor(n);
      Object.assign(g, { count: Math.max(1, Math.ceil(n.demand / ex.rate - 1e-9)),
        rate: ex.rate, label: ex.label, power: ex.power });
    } else if (n.recipe && n.machines > 0) {
      Object.assign(g, { count: n.machines, rate: n.output / n.machines, recipe: n.recipe,
        label: n.recipe.building, power: n.recipe.power || 0 });
      edges.forEach(e => {
        if (e.kind === 'ingredient' && e.to === n.itemClass && e.from !== e.to && live.has(e.from)) {
          g.inputs.push({ item: e.from, from: e.from, rate: e.rate });
        }
        // The plan's totals never count byproducts as supply, so they leave as loose ends.
        if (e.kind === 'byproduct' && e.from === n.itemClass) g.outs.push({ item: e.to, rate: e.rate, stub: true });
      });
    }
    if (g.rate) g.spare = g.rate * g.count - n.demand;
    groups.push(g);
    if (n.isRoot) {
      groups.push({ id: 'out:' + n.itemClass, itemClass: n.itemClass, recipe: null, isOutput: true,
        demand: n.request, count: 1, rate: n.request, power: 0, label: 'Output', spare: 0,
        inputs: [{ item: n.itemClass, from: n.itemClass, rate: n.request }], outs: [] });
    }
  });
  return groups;
}

function flowNodeClass(g) {
  if (g.isOutput) return 'fnode output';
  if (g.isRoot) return 'fnode root';
  if (rawClasses.has(g.itemClass)) return 'fnode raw';
  return g.recipe ? 'fnode' : 'fnode term';
}

const CELL = FlowLayout.CELL;
let flowPlaced = null, flowPlacedFor = '';

function renderFlow(refit = true) {
  const svg = $('flowSvg');
  $('flowDetail').style.display = 'none';
  if (!state.requests.length) { svg.innerHTML = ''; flowGraph = null; return; }
  const groups = buildFlowGroups();
  // Arranging is the slow part: redo it when the plan changes, not on every drag.
  const key = JSON.stringify([state.requests, state.overrides]);
  if (key !== flowPlacedFor) { flowPlaced = FlowLayout.solve(groups); flowPlacedFor = key; }
  const positions = {};
  Object.entries(state.nodePositions || {}).forEach(([id, p]) => {
    if (id.startsWith('B:') && p && isFinite(p.x) && isFinite(p.y)) {
      positions[id.slice(2)] = { x: Math.round(p.x), y: Math.round(p.y) };
    }
  });
  flowGraph = FlowLayout.route(flowPlaced, positions);
  const { blocks, belts, routers, crossings } = flowGraph;

  const hops = belts.map(() => []);
  crossings.forEach(c => hops[c.over].push(c));
  const tags = set => [...set].join(' ');
  const beltHtml = belts.map((b, i) => {
    const d = beltPath(b.points, hops[i]);
    const cls = (b.stub ? ' by' : '') + (FLUID_ITEMS.has(b.item) ? ' fluid' : '');
    return `<g class="fseg" data-hl="${tags(b.groups)}"><path class="rail" d="${d}"/><path class="fedge${cls}" d="${d}"/></g>`;
  }).join('');
  const routerHtml = routers.map((r, i) => {
    const split = r.type === 'split', fluid = FLUID_ITEMS.has(r.item);
    const name = fluid ? 'Pipe junction' : split ? 'Splitter' : 'Merger';
    return `<g class="fnode router ${r.type}" data-r="${i}" data-hl="${tags(r.groups)}" transform="translate(${r.x * CELL},${r.y * CELL}) rotate(${r.dir * 90})">
      <title>${name}: ${itemName(r.item)}</title>
      <path class="housing" d="${split ? 'M-11 -6H-6V-11H6V-6H11V6H6V11H-6V6H-11Z' : 'M-11 -6L-6 -11H6L11 -6V6L6 11H-6L-11 6Z'}"/>
      <path class="junction" d="${split ? 'M-5 0H5M0 -5V5' : 'M-5 0H5M1 -4L5 0L1 4'}"/>
    </g>`;
  }).join('');
  const nodeHtml = blocks.map(b => b.machines.map(m => machineBox(b, m)).join('')).join('');
  svg.innerHTML = `<g id="flowRoot">${beltHtml}${routerHtml}${nodeHtml}${beltLabels(flowGraph)}</g>`;
  if (refit) flowFit(); else applyFlowView();
  wireFlow(svg);
}

// Rounded belt path; a vertical run hops over each belt it crosses.
function beltPath(points, hops) {
  const px = points.map(([x, y]) => [x * CELL, y * CELL]);
  const HOP = 7;
  let d = `M${px[0]}`;
  for (let i = 1; i < px.length; i++) {
    const [x0, y0] = px[i - 1], [x, y] = px[i], next = px[i + 1];
    const dy = Math.sign(y - y0), dx = Math.sign(x - x0);
    if (dy) {
      hops.filter(h => h.x * CELL === x && (h.y * CELL - y0) * (h.y * CELL - y) < 0)
        .sort((a, b) => dy * (a.y - b.y))
        .forEach(h => {
          d += ` V${h.y * CELL - HOP * dy} A${HOP},${HOP} 0 0,${dy > 0 ? 1 : 0} ${x},${h.y * CELL + HOP * dy}`;
        });
    }
    if (!next) { d += ` L${x},${y}`; break; }
    const r = Math.min(8, Math.hypot(x - x0, y - y0) / 2, Math.hypot(next[0] - x, next[1] - y) / 2);
    d += ` L${x - dx * r},${y - dy * r} Q${x},${y} ${x + Math.sign(next[0] - x) * r},${y + Math.sign(next[1] - y) * r}`;
  }
  return d;
}

// The belt leaving each block names its item and rate; the other belts show theirs on
// hover or with "belt labels" on. Labels look for a clear spot along their own belt.
function beltLabels({ blocks, belts }) {
  const taken = blocks.flatMap(b => b.machines.map(m => (
    { x0: (b.x + m.x) * CELL, x1: (b.x + m.x + m.w) * CELL, y0: (b.y + m.y) * CELL, y1: (b.y + m.y + m.h) * CELL })));
  const named = new Set();
  const order = belts.map((b, i) => i).sort((a, z) => belts[z].flow - belts[a].flow);
  return order.map(i => {
    const b = belts[i];
    if (b.stub && !b.stubEnd) return '';
    const toOutput = b.groups.size === 2 && [...b.groups].some(id => id.startsWith('out:')); // the box says it
    const main = b.stubEnd || (b.trunk && !named.has(b.item) && !toOutput);
    if (main && !b.stub) named.add(b.item);
    const rate = `${fmt(b.flow)} ${unitOf(b.item)}`;
    const tier = FLUID_ITEMS.has(b.item) ? '' : beltLabel(b.flow);
    const text = b.stub ? `${fmt(b.flow)} ${itemName(b.item)} byproduct`
      : main ? `${fmt(b.flow)} ${itemName(b.item)}${tier.startsWith('×') ? ` · ${tier}` : ''}`
      : tier ? `${rate} · ${tier}` : rate;
    const w = text.length * 5.9 + 6;
    let best = null;
    for (let k = 1; k < b.points.length; k++) {
      const [x1, y1] = b.points[k - 1], [x2, y2] = b.points[k];
      const len = Math.abs(x2 - x1) + Math.abs(y2 - y1);
      for (let t = 0.5; t <= len; t += 0.5) {
        const x = (x1 + Math.sign(x2 - x1) * t) * CELL, y = (y1 + Math.sign(y2 - y1) * t) * CELL;
        for (const ly of [y - 8, y + 16]) {
          const box = { x0: x - w / 2, x1: x + w / 2, y0: ly - 10, y1: ly + 3 };
          const clash = !main ? 0 : taken.filter(o => o.x0 < box.x1 && o.x1 > box.x0 && o.y0 < box.y1 && o.y1 > box.y0).length;
          const cost = clash * 1000 + (y1 === y2 ? 0 : 40) + (ly > y ? 5 : 0) + Math.abs(t - len / 2);
          if (!best || cost < best.cost) best = { cost, x, ly, box };
        }
      }
    }
    if (main) taken.push(best.box);
    return `<g class="fseg" data-hl="${[...b.groups].join(' ')}"><text class="felabel${main ? ' main' : ''}" x="${best.x}" y="${best.ly}" text-anchor="middle">${text}</text></g>`;
  }).join('');
}

// one box = one physical machine
function machineBox(b, m) {
  const g = b.group, name = itemName(g.itemClass), w = m.w * CELL, h = m.h * CELL - 8;
  const words = name.split(' ');
  let lines = [name];
  if (name.length > 18 && words.length > 1) {
    const cut = words.map((_, i) => i).slice(1).sort((p, q) =>
      Math.abs(words.slice(0, p).join(' ').length - name.length / 2) -
      Math.abs(words.slice(0, q).join(' ').length - name.length / 2))[0];
    lines = [words.slice(0, cut).join(' '), words.slice(cut).join(' ')];
  }
  const rate = `${fmt(g.rate || g.demand)} ${unitOf(g.itemClass)}${g.rate ? '' : ' needed'}`;
  const spare = g.spare > 0.005 && m.idx === g.count - 1 ? `<tspan class="spare"> · ${fmt(g.spare)} spare</tspan>` : '';
  const ports = m.ports.map(p =>
    `<path class="port" transform="translate(${(p.x - m.x) * CELL},${(p.y - m.y) * CELL - 4}) rotate(${p.dir * 90})" d="M-4 -6H1L6 0L1 6H-4Z"/>`).join('');
  const gap = lines.length > 1 && h < 70 ? 12 : 14;
  const top = h / 2 + 3 - gap * (lines.length + 1) / 2;
  return `<g class="${flowNodeClass(g)}" data-building="${g.label}" data-b="${b.id}" data-m="${m.idx}" data-hl="${b.id}" transform="translate(${(b.x + m.x) * CELL},${(b.y + m.y) * CELL + 4})">
    <title>${name}${g.count > 1 ? ' #' + (m.idx + 1) : ''} · ${g.label} · ${rate}</title>
    <rect width="${w}" height="${h}" rx="${g.label === 'Constructor' ? 10 : 3}"/>${ports}
    <g transform="translate(${w / 2},${top})" text-anchor="middle">
      <text class="sub" y="0">${g.label}</text>
      ${lines.map((t, i) => `<text y="${(i + 1) * gap}">${t}</text>`).join('')}
      <text class="rate" y="${(lines.length + 1) * gap}">${rate}${spare}</text>
    </g>
  </g>`;
}

function flowBBox() {
  const xs = [], ys = [];
  flowGraph.blocks.forEach(b => {
    xs.push(b.x + b.box.x0, b.x + b.box.x1);
    ys.push(b.y + b.box.y0, b.y + b.box.y1);
  });
  flowGraph.belts.forEach(b => b.points.forEach(([x, y]) => { xs.push(x - 1, x + 1); ys.push(y - 1, y + 1); }));
  return { minX: Math.min(...xs) * CELL, minY: Math.min(...ys) * CELL,
    maxX: Math.max(...xs) * CELL, maxY: Math.max(...ys) * CELL };
}

function flowFit() {
  if (!flowGraph) return;
  const svg = $('flowSvg');
  const rect = svg.getBoundingClientRect();
  const bb = flowBBox();
  const bw = bb.maxX - bb.minX, bh = bb.maxY - bb.minY;
  if (!rect.width || !bw || !bh) return;
  const k = Math.min(1.2, Math.min(rect.width / bw, rect.height / bh) * 0.95);
  flowView.k = Math.max(0.15, k);
  flowView.x = (rect.width - bw * flowView.k) / 2 - bb.minX * flowView.k;
  flowView.y = (rect.height - bh * flowView.k) / 2 - bb.minY * flowView.k;
  applyFlowView();
}

function applyFlowView() {
  const g = $('flowRoot');
  if (g) g.setAttribute('transform',
    `translate(${flowView.x},${flowView.y}) scale(${flowView.k})`);
}

// ---------- manual dragging ----------
// A block moves as one piece so its shared belts stay straight; belts re-route live.
let flowDrag = null;   // {id, startX, startY, startCX, startCY, moved}
let flowDragRaf = null;
function startFlowDrag(e, id) {
  const b = flowGraph && flowGraph.blocks.find(x => x.id === id);
  if (e.button !== 0 || !b) return;
  e.preventDefault();
  flowDrag = { id, startX: b.x, startY: b.y, startCX: e.clientX, startCY: e.clientY, moved: false };
}
function flowDragMove(e) {
  if (!flowDrag || !flowGraph) return;
  const k = flowView.k || 1;
  const dx = (e.clientX - flowDrag.startCX) / k;
  const dy = (e.clientY - flowDrag.startCY) / k;
  if (!flowDrag.moved && Math.abs(dx) < 3 && Math.abs(dy) < 3) return; // a click, not a drag
  flowDrag.moved = true;
  const to = { x: flowDrag.startX + Math.round(dx / CELL), y: flowDrag.startY + Math.round(dy / CELL) };
  const at = state.nodePositions['B:' + flowDrag.id];
  if (at && at.x === to.x && at.y === to.y) return;
  state.nodePositions['B:' + flowDrag.id] = to;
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
    const id = g.dataset.b;
    const ids = g.dataset.hl.split(' ');
    g.addEventListener('mouseenter', () => {
      root.classList.add('hovering');
      // a machine lights up its block and every belt in or out; a junction, the belts it joins
      const hit = el => {
        const tags = el.dataset.hl.split(' ');
        return id ? tags.includes(id) : ids.every(t => tags.includes(t)) || (el.dataset.b && ids.includes(el.dataset.b));
      };
      root.querySelectorAll('.fnode, .fseg').forEach(el => { if (el === g || hit(el)) el.classList.add('hl'); });
    });
    g.addEventListener('mouseleave', () => {
      root.classList.remove('hovering');
      root.querySelectorAll('.hl').forEach(el => el.classList.remove('hl'));
    });
    if (id) g.addEventListener('mousedown', e => startFlowDrag(e, id));
    g.addEventListener('click', () => (id ? showMachineDetail(id, +g.dataset.m) : showRouterDetail(+g.dataset.r)));
  });
}

function showFlowDetail(title, body) {
  const el = $('flowDetail');
  el.innerHTML = `<strong>${title}</strong> <span class="x" id="flowDetailX">✕</span><br>${body}`;
  el.style.display = 'block';
  $('flowDetailX').onclick = () => { el.style.display = 'none'; };
}

function showRouterDetail(i) {
  const r = flowGraph.routers[i], kind = FLUID_ITEMS.has(r.item) ? 'Pipe junction' : r.type === 'split' ? 'Splitter' : 'Merger';
  showFlowDetail(`${kind} · ${itemName(r.item)}`, `<span class="muted">${r.ins} in · ${r.outs} out</span>`);
}

function showMachineDetail(id, idx) {
  const g = flowGraph.blocks.find(b => b.id === id).group;
  const unit = unitOf(g.itemClass), name = itemName(g.itemClass);
  if (g.isOutput) { showFlowDetail(`${name} output`, `${fmt(g.demand)} ${unit} requested.`); return; }
  if (!g.rate) { showFlowDetail(name, `${fmt(g.demand)} ${unit} needed — no factory recipe in this plan.`); return; }
  const r = g.recipe;
  let html = r ? `${r.name}${r.alt ? ' <span class="warn">[ALT]</span>' : ''} — ${r.building}, ${fmt(r.dur)}s<br>` : `${g.label}<br>`;
  html += `This machine: ${fmt(g.rate)} ${unit}${g.power ? ' · ' + fmtPower(g.power) : ''}<br>`;
  html += `All ${g.count}: ${fmt(g.rate * g.count)} ${unit}, ${fmt(g.demand)} used${g.spare > 0.005 ? `, ${fmt(g.spare)} spare` : ''}`;
  if (r) {
    html += '<br><span class="muted">Inputs: ' + r.ingredients.map(i => `${fmt(i.amount)} ${itemName(i.item)}`).join(', ') +
      '<br>Outputs: ' + r.products.map(p => `${fmt(p.amount)} ${itemName(p.item)}`).join(', ') + '</span>';
  }
  showFlowDetail(`${name}${g.count > 1 ? ' #' + (idx + 1) : ''}`, html);
}

// A display preference, so it belongs to this browser rather than to a saved plan.
const DARK_KEY = 'satplanner.flowDark';
function setFlowDark(on) {
  $('flowDark').checked = on;
  document.querySelector('.flowcanvas').classList.toggle('dark', on);
}
setFlowDark(localStorage.getItem(DARK_KEY) === '1');
$('flowDark').onchange = e => {
  setFlowDark(e.target.checked);
  localStorage.setItem(DARK_KEY, e.target.checked ? '1' : '0');
};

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