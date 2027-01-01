# Satisfactory Planner

Personal production-chain planner for Satisfactory (game data: 1.1 snapshot, 2026-12-28).

## What it does

- Pick any item + target rate → full recursive production chain: machines needed
  (exact + rounded up), power draw, ingredient rates, byproducts.
- Every node has a recipe dropdown — switch between base recipes, alternate recipes
  and packaging variants; the whole chain recomputes.
- **Flowchart tab** — machine-level buildable layout:
  - one box = one physical machine; **round-up model** — whole machines at full
    speed, output rounded up to meet demand; the last machine shows what is spare
  - each recipe is a **block**: a row of machines sharing one belt per ingredient,
    with a splitter (cross) or merger (arrow) beside each machine, never more than
    3 belts in or out
  - bigger recipes can fold into two facing columns with a shared belt between them
  - blocks are arranged to keep crossings and belt length down, then a pathfinder
    routes belts around them; belts never run behind a machine. Recipes with two or
    more ingredients still need some crossings beside the machines (a conveyor lift
    in game); they are drawn as hops
  - belts leaving a block show item and rate; the rest show rate + belt tier on
    hover or via "belt labels". "×2 Mk.3" means that run needs two parallel belts
  - byproducts leave as dashed loose ends, because the plan's totals do not count
    them as supply for other recipes
  - Miner Mk.2 is the default for solid resources; pipes are blue
  - optional dark background (remembered in this browser)
  - pan/zoom/fit; click a machine for detail; drag a machine to move its whole block
    and the belts re-route around it
- Summary tab: produced/consumed/net per item, machines per building, total power.
- Raw resources tab: extractor/miner counts per node purity (miners, oil extractors,
  water extractors, resource wells).
- Power tab: total grid draw at flowchart defaults plus a full generator chain
  (fuel consumption → generator counts → water draw) with generator/fuel pickers.
- Multiple production requests per plan; plans save to browser localStorage;
  JSON export/import.

## Files

- `index.html` + `app.js` — the app (no build step, no dependencies)
- `flow-layout.js` — flowchart arrangement and belt routing (no DOM); check it with
  `node --test`
- `data.js` — generated game data (`window.GAME_DATA`)
- `gen_data.py` — regenerates `data.js` from `data/planning-context.json`
- `data/planning-context.json` — raw snapshot from
  https://satisfactory-api-yfw1.onrender.com/planning-context (open project
  aringadre76/satisfactory-api, parsed from game descriptors)

## Data notes / corrections applied on top of the raw snapshot

- Fluid amounts converted from internal game units to m³ (÷1000). Verified against
  satisfactory.wiki.gg (e.g. Plastic: 3 m³ crude oil → 2 plastic + 1 heavy oil residue).
- Alternate-recipe flag follows the wiki naming convention ("Alternate: X"). The raw
  data flags the base Refinery Turbofuel recipe as alternate; the wiki lists it as base.
- 4 buildings missing from the API added with verified 1.1 power values:
  Blender 75 MW, Converter avg 250 MW (100–400 variable),
  Particle Accelerator (per-recipe 250–750 or 500–1500 MW, avg used),
  Quantum Encoder avg 1000 MW (0.1–2000 variable).
- Miner rates: Mk1/2/3 = 60/120/240 per min on normal nodes; purity ×0.5/×1/×2.
  Oil Extractor 120 m³/min (40 MW), Water Extractor 120 m³/min (20 MW, open water,
  no purity), Resource Well Extractor 60 m³/min (+ 150 MW pressurizer per well).

## To update data

1. `curl -s https://satisfactory-api-yfw1.onrender.com/planning-context -o data/planning-context.json`
2. `python3 gen_data.py`

## Known limitations (v1)

- No overclocking / power shards / Somersloops (all rates at 100% clock).
- No canvas node graph — chain is a tree; shared ingredients appear under each parent
  (aggregated in the Summary tab).
- Plans live in browser localStorage only.