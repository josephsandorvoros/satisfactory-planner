#!/usr/bin/env python3
"""Generate data.js (normalized Satisfactory 1.1 game data) from data/planning-context.json.

Fixes applied vs. the raw API snapshot:
- fluid ingredient/product amounts converted from internal game units to m^3 (÷1000)
- alternate-recipe flag follows wiki naming convention ("Alternate: X"); the game data
  flags the base Refinery Turbofuel recipe as alternate, the wiki lists it as base
- 4 buildings missing from the API added (Blender, Converter, Particle Accelerator,
  Quantum Encoder) with verified 1.1 power values
"""
import json, re

FLUIDS = {
    'Desc_LiquidOil_C', 'Desc_Water_C', 'Desc_NitrogenGas_C', 'Desc_LiquidFuel_C',
    'Desc_LiquidTurboFuel_C', 'Desc_RocketFuel_C', 'Desc_IonizedFuel_C', 'Desc_LiquidBiofuel_C',
    'Desc_SulfuricAcid_C', 'Desc_AluminaSolution_C', 'Desc_HeavyOilResidue_C',
    'Desc_DarkEnergy_C', 'Desc_QuantumEnergy_C', 'Desc_NitricAcid_C', 'Desc_DissolvedSilica_C',
}

PA_POWER = {  # className -> (min, max, avg) MW — satisfactory.wiki.gg Particle Accelerator (1.1)
    'Recipe_DarkMatter_C': (500, 1500, 1000),
    'Recipe_Alternate_DarkMatter_Trap_C': (500, 1500, 1000),
    'Recipe_Alternate_DarkMatter_Crystallization_C': (500, 1500, 1000),
    'Recipe_Ficsonium_C': (500, 1500, 1000),
    'Recipe_SpaceElevatorPart_9_C': (500, 1500, 1000),
    'Recipe_Diamond_C': (250, 750, 500),
    'Recipe_Alternate_Diamond_Turbo_C': (250, 750, 500),
    'Recipe_Alternate_Diamond_Petroleum_C': (250, 750, 500),
    'Recipe_Alternate_Diamond_OilBased_C': (250, 750, 500),
    'Recipe_Alternate_Diamond_Cloudy_C': (250, 750, 500),
    'Recipe_Plutonium_C': (250, 750, 500),
    'Recipe_Alternate_InstantPlutoniumCell_C': (250, 750, 500),
}

# Power generators: fuel -> MW output. Verified against satisfactory.wiki.gg and
# fuel-consumption tables; energy math is internally consistent (Coal generator:
# 75 MW = 4500 MJ/min / 300 MJ per Coal = 15 Coal/min; Nuclear: 2500 MW =
# 150000 MJ/min / 750000 MJ per U rod = 0.2 rods/min). Every generator except the
# Biomass Burner runs at fixed full output; the Biomass Burner throttles its burn
# rate to match demand. Geothermal Generator (50-600 MW, geology-only) and Alien
# Power Augmenter (500 MW, fuelless) have no fuel chain and are excluded.
POWER_GENERATORS = [
    {'name': 'Biomass Burner', 'mw': 30.0, 'throttles': True, 'water': 0.0, 'fuels': [
        {'name': 'Solid Biofuel', 'cls': 'Desc_Biofuel_C', 'rate': 4.0, 'fluid': False, 'default': True},
        {'name': 'Biomass', 'cls': 'Desc_GenericBiomass_C', 'rate': 10.0, 'fluid': False},
        {'name': 'Mycelia', 'cls': 'Desc_Mycelia_C', 'rate': 90.0, 'fluid': False},
        {'name': 'Wood', 'cls': 'Desc_Wood_C', 'rate': 18.0, 'fluid': False},
        {'name': 'Leaves', 'cls': 'Desc_Leaves_C', 'rate': 120.0, 'fluid': False},
    ]},
    {'name': 'Coal-Powered Generator', 'mw': 75.0, 'throttles': False, 'water': 45.0, 'fuels': [
        {'name': 'Coal', 'cls': 'Desc_Coal_C', 'rate': 15.0, 'fluid': False, 'default': True},
        {'name': 'Compacted Coal', 'cls': 'Desc_CompactedCoal_C', 'rate': 7.143, 'fluid': False},
        {'name': 'Petroleum Coke', 'cls': 'Desc_PetroleumCoke_C', 'rate': 25.0, 'fluid': False},
    ]},
    {'name': 'Fuel-Powered Generator', 'mw': 250.0, 'throttles': False, 'water': 0.0, 'fuels': [
        {'name': 'Fuel', 'cls': 'Desc_LiquidFuel_C', 'rate': 20.0, 'fluid': True, 'default': True},
        {'name': 'Turbofuel', 'cls': 'Desc_LiquidTurboFuel_C', 'rate': 7.5, 'fluid': True},
        {'name': 'Ionized Fuel', 'cls': 'Desc_IonizedFuel_C', 'rate': 3.0, 'fluid': True},
        {'name': 'Rocket Fuel', 'cls': 'Desc_RocketFuel_C', 'rate': 4.167, 'fluid': True},
    ]},
    {'name': 'Nuclear Power Plant', 'mw': 2500.0, 'throttles': False, 'water': 240.0, 'fuels': [
        {'name': 'Uranium Fuel Rod', 'cls': 'Desc_NuclearFuelRod_C', 'rate': 0.2, 'fluid': False, 'default': True},
        {'name': 'Plutonium Fuel Rod', 'cls': 'Desc_PlutoniumFuelRod_C', 'rate': 0.1, 'fluid': False},
        {'name': 'Ficsonium Fuel Rod', 'cls': 'Desc_FicsoniumFuelRod_C', 'rate': 1.0, 'fluid': False},
    ]},
]

def base(ic):
    m = re.search(r"([A-Za-z0-9_]+_C)'?$", ic)
    return m.group(1) if m else ic

def fluid_amount(item_class, amount):
    if item_class in FLUIDS:
        return round(amount / 1000.0, 3)
    return amount

def main():
    with open('data/planning-context.json') as f:
        d = json.load(f)

    buildings = [
        {'name': b['displayName'], 'type': b['buildingType'],
         'power': b['powerConsumption'], 'variable': None}
        for b in d['buildings']
    ]
    buildings += [
        {'name': 'Blender', 'type': 'Blender', 'power': 75.0, 'variable': None},
        {'name': 'Converter', 'type': 'Converter', 'power': 250.0, 'variable': [100.0, 400.0]},
        {'name': 'Particle Accelerator', 'type': 'HadronCollider', 'power': None,
         'variable': None, 'perRecipePower': PA_POWER},
        {'name': 'Quantum Encoder', 'type': 'QuantumEncoder', 'power': 1000.0,
         'variable': [0.1, 2000.0]},
    ]

    prodin_map = {'Constructor': 'Constructor', 'Assembler': 'Assembler',
                  'Manufacturer': 'Manufacturer', 'Smelter': 'Smelter', 'Foundry': 'Foundry',
                  'Refinery': 'Refinery', 'Packager': 'Packager', 'Blender': 'Blender',
                  'Converter': 'Converter', 'HadronCollider': 'Particle Accelerator',
                  'QuantumEncoder': 'Quantum Encoder', 'AutomatedWorkBench': 'Handcraft'}
    bld_by_name = {b['name']: b for b in buildings if b['name'] != 'Handcraft'}

    recipes = []
    for r in d['recipes']:
        produced_in = [prodin_map.get(p, p) for p in r['producedIn']]
        fac = [p for p in produced_in if p != 'Handcraft']
        bname = fac[0] if fac else None
        power = vrange = None
        if bname and bname in bld_by_name:
            b = bld_by_name[bname]
            prp = b.get('perRecipePower')
            if prp and r['className'] in prp:
                lo, hi, avg = prp[r['className']]
                power, vrange = avg, [lo, hi]
            elif b['power'] is not None:
                power = b['power']
                vrange = b.get('variable')
        recipes.append({
            'className': r['className'], 'name': r['displayName'],
            'alt': r['displayName'].startswith('Alternate:'),
            'dur': r['manufacturingDuration'], 'building': bname,
            'power': power, 'powerRange': vrange,
            'ingredients': [{'item': base(i['itemClass']),
                             'amount': fluid_amount(base(i['itemClass']), i['amount'])}
                            for i in r['ingredients']],
            'products': [{'item': base(p['itemClass']),
                          'amount': fluid_amount(base(p['itemClass']), p['amount'])}
                         for p in r['products']],
        })

    items = [{'className': i['className'], 'name': i['displayName'], 'type': i['itemType'],
              'fluid': i['className'] in FLUIDS} for i in d['items']]

    miners = [{'mk': m['mk'], 'name': m['display_name'],
               'rate': m['itemsPerCycle'] * 60.0 / m['extractCycleTime'],
               'power': m['powerConsumption']} for m in d['miners']]

    fluid_extractors = [
        {'name': 'Oil Extractor', 'rate': 120.0, 'power': 40.0, 'purity': True},
        {'name': 'Water Extractor', 'rate': 120.0, 'power': 20.0, 'purity': False},
        {'name': 'Resource Well Extractor', 'rate': 60.0, 'power': 0.0, 'purity': True,
         'note': 'Needs one Resource Well Pressurizer (150 MW) per well'},
    ]

    raws = [{'className': r['className'], 'name': r['displayName'], 'nodeType': r['resourceType']}
            for r in d['raw_resources']]
    fluid_raw_types = {'Liquid Oil': 'Oil Extractor', 'Water': 'Water Extractor',
                       'Nitrogen Gas': 'Resource Well Extractor'}

    # Belt throughput (items/min) — verified against satisfactory.wiki.gg Conveyor Belts.
    # (The API's 'speed' field is movement speed in cm/s·10, not throughput.)
    belts = [
        {'mk': 1, 'name': 'Mk.1', 'rate': 60.0},
        {'mk': 2, 'name': 'Mk.2', 'rate': 120.0},
        {'mk': 3, 'name': 'Mk.3', 'rate': 270.0},
        {'mk': 4, 'name': 'Mk.4', 'rate': 480.0},
        {'mk': 5, 'name': 'Mk.5', 'rate': 780.0},
        {'mk': 6, 'name': 'Mk.6', 'rate': 1200.0},
    ]

    out = {'items': items, 'recipes': recipes, 'buildings': buildings, 'miners': miners,
           'fluidExtractors': fluid_extractors, 'rawResources': raws,
           'fluidRawTypes': fluid_raw_types, 'belts': belts,
           'powerGenerators': POWER_GENERATORS,
           'gameVersion': 'Satisfactory 1.1 — data snapshot 2026-12-28'}

    with open('data.js', 'w') as f:
        f.write('// Satisfactory game data snapshot — normalized (see gen_data.py)\n')
        f.write('window.GAME_DATA = ')
        json.dump(out, f, separators=(',', ':'))
        f.write(';\n')

    bad = [r['name'] for r in recipes if r['building'] and r['power'] is None]
    print(f"wrote data.js: {len(recipes)} recipes, {len(items)} items, unresolved power: {bad}")

if __name__ == '__main__':
    main()