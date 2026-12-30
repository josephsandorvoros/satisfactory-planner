# Satisfactory Planner

Personal production-chain planner for Satisfactory (game data: 1.1 snapshot, 2026-12-28).

## What it does

- Pick any item + target rate → full recursive production chain: machines needed
  (exact + rounded up), power draw, ingredient rates, byproducts.
- Every node has a recipe dropdown — switch between base recipes, alternate recipes
  and packaging variants; the whole chain recomputes.
- **Flowchart tab** — machine-level buildable layout (modeled on the
  satisfactory-calculator production planner):
  - one box = one physical machine; **round-up model** — whole machines at full
    speed, output rounded up to meet demand; the excess overflows and shows as a
    dashed "+N surplus" stub (matches modular factory builds)
  - one line = one conveyor belt run, routed as right-angle **elbows like pipes**
    (parallel belts stagger their vertical runs so they don't overlap)
  - multi-belt ports route through real draggable **splitter/merger nodes**,
    honoring the build limit of 3 belts per router: bigger ports cascade extra
    routers (6 inputs → two first-level mergers of 3 → a top merger → machine),
    and every machine keeps a single belt in and out
  - rates + belt tiers appear on hover, or on all belts via the "belt labels"
    toggle; Miner Mk.2 is the flowchart default for solid resources
  - pan/zoom/fit; click a machine for recipe/rate/power detail
  - cycle-safe layout: endgame chains loop (Quantum Encoder byproducts feed back
    into their own ingredient chain), so columns are computed via SCC condensation
    — loop items share a column instead of blowing the graph up to hundreds wide
- Summary tab: produced/consumed/net per item, machines per building, total power.
- Raw resources tab: extractor/miner counts per node purity (miners, oil extractors,
  water extractors, resource wells).
- Power tab: total grid draw at flowchart defaults plus a full generator chain
  (fuel consumption → generator counts → water draw) with generator/fuel pickers.
- Multiple production requests per plan; plans save to browser localStorage;
  JSON export/import.

## Files

- `index.html` + `app.js` — the app (no build step, no dependencies)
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