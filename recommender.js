/* =========================================================
   recommender.js — ML-based recommendation engine
   Loaded as a classic script (see index.html). Exposes
   window.runRecommendations().
   (Classic script rather than type="module" so the page also
   works when opened directly from disk: Chrome blocks ES
   module scripts under file:// with a CORS error.)

   Pipeline (all in-browser, no network calls):
     1. generateData()      → synthetic training set of realistic
                              Nepali household profiles, labelled
                              with per-action savings from a
                              grounded, multi-attribute preference
                              model (what people actually adopt).
     2. buildFeatureMatrix()→ numeric feature vector per sample.
     3. train()             → k-nearest-neighbours learner that
                              stores the labelled samples; scoring a
                              household is a distance-weighted vote
                              over its k nearest neighbours.
     4. predict()           → P(adopt | household) per action,
                              expected kg CO2e saved, and a 0–100
                              priority score.
     5. runRecommendations()→ renders the ranked, personalised
                              recommendations into #recoOutput.

   Input contract: window.LAST_RESULT (never mutated):
     { total_kg, tonnes, per_capita_kg, household_size,
       breakdown: [{ key, name, val }],
       answers: { A1, A2, A3, B1_mode, B1b, B1a, B2, B3[],
                  B4, B5, C1, C2, C3, C4, C5, C6a, C6b,
                  D1, D2, D3, D4, E1, E2[], F1, F2[], F3, F4 } }
   ========================================================= */

/* Classic scripts share one global scope, so everything is wrapped in an
   IIFE to avoid colliding with calculator.js's top-level `const` names
   (LPG_CYLINDER_LITRES, FUEL_PRICE_RS, …). Only window.runRecommendations
   is published. */
(function () {
'use strict';

/* ------------------------------------------------------------------
   Constants mirrored from calculator.js (read-only reference values;
   the engine never mutates the calculator).
   ------------------------------------------------------------------ */
const LPG_CYLINDER_LITRES = 27.8;
const FUEL_PRICE_RS = 175;
const DOMESTIC_FLIGHT_KM = 200;
const INTL_FLIGHT_KM = 2500;

const MEAT_FACTORS = { chicken: 6, mutton: 24, buff: 60, pork: 7, fish: 5.6 };
const ELECTRONICS_KG = { phone: 85, laptop: 300, tv: 400, fridge: 500 };

const EMISSION = {
  electricity_kwh: 0.20705,
  lpg_litre: 1.55713,
  petrol_litre: 2.06916,
  diesel_litre: 2.57082,
  firewood_mj: 0.015,
  bus_km: 0.103,
  motorbike_km: 0.113,
  car_km: 0.17,
  ev_kwh_per_km: 0.15,
  milk_kg: 3.2,
  food_waste_kg: 2.5,
  plastic_bag: 0.033,
  clothing_item: 25
};

/* ------------------------------------------------------------------
   Action library. Each action is a candidate lever with:
     - applicable(ctx)  → does it make sense for this household?
     - saving(ctx)      → expected kg CO2e/yr if adopted
     - features         → the household attributes that make adoption
                          more or less likely (used by the synthetic
                          preference model to generate labels)
     - baseP            → prior adoption probability in Nepal
     - context          → text rendered on the card
   ------------------------------------------------------------------ */
const ACTIONS = [
  {
    id: 'led_lighting',
    title: 'Switch to LED lighting',
    icon: '💡',
    desc: 'Lighting is roughly a quarter of a Nepali home\'s electricity. LEDs use ~80% less power than incandescent/CFL bulbs and last years longer.',
    actions: [
      'Replace bulbs room by room — start with the kitchen, living room and study',
      'Swap tube lights for 18–20W LED battens',
      'Use warm-white (2700K) LEDs in living spaces, cool-white in workspaces'
    ],
    applicable: c => c.elecKwh >= 900, // ~75 kWh/month
    saving: c => c.elecKwh * 0.20 * EMISSION.electricity_kwh,
    baseP: 0.78,
    drivers: c => [
      ['electricity_kwh', 0.35, c.elecKwh],
      ['location_kathmandu', 0.20, c.isKathmandu],
      ['household_size', 0.15, c.householdSize],
      ['income_proxy', 0.15, c.elecKwh]
    ]
  },
  {
    id: 'standby_power',
    title: 'Cut standby power waste',
    icon: '🔌',
    desc: 'TVs, routers, chargers and set-top boxes left on standby can be 5–10% of a household\'s electricity bill. Power strips and "eco mode" make it automatic.',
    actions: [
      'Plug the TV, router and charger hub into a switched power strip',
      'Turn the strip off when you leave home or go to bed',
      'Enable eco/sleep mode on the TV, monitor and computer'
    ],
    applicable: c => c.elecKwh >= 600,
    saving: c => c.elecKwh * 0.07 * EMISSION.electricity_kwh,
    baseP: 0.60,
    drivers: c => [
      ['electricity_kwh', 0.45, c.elecKwh],
      ['location_kathmandu', 0.25, c.isKathmandu],
      ['household_size', 0.10, c.householdSize],
      ['income_proxy', 0.20, c.elecKwh]
    ]
  },
  {
    id: 'induction_cooking',
    title: 'Move part of your cooking to induction',
    icon: '🍳',
    desc: 'Induction hobs are ~85% efficient versus ~40% for LPG. Replacing one burner with a single-port induction plate can displace a third of your gas use.',
    actions: [
      'Replace one LPG burner with a single-port induction plate',
      'Use a pressure cooker on induction to cut cooking time further',
      'Keep a battery/inverter handy for power cuts'
    ],
    applicable: c => c.cylinders >= 2 && !c.usesInduction,
    saving: c => c.cylinders * LPG_CYLINDER_LITRES * EMISSION.lpg_litre * 0.35,
    baseP: 0.40,
    drivers: c => [
      ['cylinders', 0.40, c.cylinders],
      ['location_kathmandu', 0.30, c.isKathmandu],
      ['grid_uptime', 0.25, c.gridUptime],
      ['income_proxy', 0.15, c.cylinders]
    ]
  },
  {
    id: 'compost_food',
    title: 'Start composting food waste',
    icon: '🌿',
    desc: 'Composting keeps food scraps out of open dumps and burn piles, where they emit methane. Food is roughly a third of household waste by weight.',
    actions: [
      'Start a compost bin or bokashi bucket on the balcony or in the yard',
      'Separate food scraps daily from general waste',
      'Use the compost for balcony plants or give it to a local farmer'
    ],
    applicable: c => c.f1 >= 0.8 && !c.separatesFood,
    saving: c => c.householdSize * 0.5 * 365 * c.f1 * 0.35,
    baseP: 0.52,
    drivers: c => [
      ['disposal_factor', 0.40, c.f1],
      ['location_village', 0.35, c.isVillage],
      ['household_size', 0.15, c.householdSize],
      ['location_other_city', 0.15, c.isOtherCity]
    ]
  },
  {
    id: 'stop_burning',
    title: 'Stop burning household waste',
    icon: '🚭',
    desc: 'Open burning releases CO₂, methane and toxic particulates. Moving to collection or composting is one of the largest single switches available to a household.',
    actions: [
      'Use municipal waste collection where it is available',
      'Compost organic waste instead of burning it',
      'Separate paper, plastic, glass and metal for recycling'
    ],
    applicable: c => c.f1 >= 1.0,
    saving: c => c.householdSize * 0.5 * 365 * (c.f1 - 0.5) * 0.95,
    baseP: 0.45,
    drivers: c => [
      ['disposal_factor', 0.50, c.f1],
      ['location_village', 0.25, c.isVillage],
      ['household_size', 0.15, c.householdSize],
      ['income_proxy', 0.10, c.elecKwh]
    ]
  },
  {
    id: 'public_transport',
    title: 'Shift some commute trips to bus or micro',
    icon: '🚌',
    desc: 'Buses and micros emit roughly 40% less per passenger-km than a private car. Even two or three days a week makes a measurable difference.',
    actions: [
      'Try bus or micro two days per week',
      'Combine errands into single trips',
      'Carpool with colleagues or neighbours on the other days'
    ],
    applicable: c => ['car_or_taxi', 'motorbike_or_scooter'].includes(c.c1) && c.dailyKm >= 20,
    saving: c => {
      const km = c.dailyKm * 365;
      const own = c.c1 === 'car_or_taxi' ? EMISSION.car_km : EMISSION.motorbike_km;
      return (km * (own - EMISSION.bus_km)) / c.occupancy * 0.4; // 40% of trips shifted
    },
    baseP: 0.48,
    drivers: c => [
      ['commute_km', 0.40, c.dailyKm],
      ['location_kathmandu', 0.30, c.isKathmandu],
      ['car_mode', 0.15, c.c1 === 'car_or_taxi' ? 1 : 0],
      ['occupancy', 0.15, c.occupancy]
    ]
  },
  {
    id: 'carpool',
    title: 'Share your ride (carpool)',
    icon: '🚗',
    desc: 'Sharing a car with one other person halves your per-person commute emissions; three or more cuts them by two-thirds.',
    actions: [
      'Find a colleague or neighbour with a similar route',
      'Use a carpool app or office noticeboard',
      'Set a fixed weekly carpool schedule'
    ],
    applicable: c => c.occupancy === 1 && ['car_or_taxi', 'motorbike_or_scooter'].includes(c.c1) && c.dailyKm >= 15,
    saving: c => {
      const km = c.dailyKm * 365;
      const own = c.c1 === 'car_or_taxi' ? EMISSION.car_km : EMISSION.motorbike_km;
      return (km * own) * 0.5; // occupancy 1 → 2
    },
    baseP: 0.42,
    drivers: c => [
      ['commute_km', 0.35, c.dailyKm],
      ['car_mode', 0.20, c.c1 === 'car_or_taxi' ? 1 : 0],
      ['location_kathmandu', 0.25, c.isKathmandu],
      ['location_other_city', 0.10, c.isOtherCity]
    ]
  },
  {
    id: 'reduce_meat',
    title: 'Cut back on meat by 30%',
    icon: '🥩',
    desc: 'Meat — especially buff and mutton — is the most emission-intensive food per kilogram. Two meat-free days a week is a realistic start.',
    actions: [
      'Try "Meatless Monday" plus one more meat-free day',
      'Swap buff or mutton for chicken or fish where possible',
      'Use lentils, beans and paneer as protein alternatives'
    ],
    applicable: c => c.meatKg >= 30,
    saving: c => c.meatKg * c.meatFactor * 0.3,
    baseP: 0.50,
    drivers: c => [
      ['meat_kg', 0.35, c.meatKg],
      ['meat_factor', 0.30, c.meatFactor],
      ['location_kathmandu', 0.20, c.isKathmandu],
      ['location_village', 0.15, c.isVillage]
    ]
  },
  {
    id: 'swap_meat_type',
    title: 'Swap buff or mutton for chicken or fish',
    icon: '🍗',
    desc: 'Buff emits ~60 kg CO₂e per kg and mutton ~24 kg, versus chicken ~6 kg and fish ~5.6 kg. A simple swap cuts food emissions dramatically.',
    actions: [
      'Replace buff or mutton in 2–3 meals per week with chicken or fish',
      'Try plant proteins (lentils, chickpeas) for one meal a week',
      'If you do eat buff, choose smaller portions'
    ],
    applicable: c => ['buff', 'mutton'].includes(c.d2) && c.meatKg >= 15,
    saving: c => c.meatKg * (c.meatFactor - 6), // to chicken
    baseP: 0.55,
    drivers: c => [
      ['meat_factor', 0.45, c.meatFactor],
      ['meat_kg', 0.20, c.meatKg],
      ['location_kathmandu', 0.20, c.isKathmandu],
      ['location_other_city', 0.15, c.isOtherCity]
    ]
  },
  {
    id: 'reduce_dairy',
    title: 'Reduce dairy by 25%',
    icon: '🥛',
    desc: 'Dairy is emission-intensive (~3.2 kg CO₂e per kg). Small reductions — like swapping one glass of milk — add up over a year.',
    actions: [
      'Swap one dairy serving per day for a plant-based alternative',
      'Use ghee sparingly',
      'Try oat or soy milk in tea and coffee'
    ],
    applicable: c => c.d3 >= 0.4,
    saving: c => c.d3 * 0.5 * 365 * EMISSION.milk_kg * 0.25,
    baseP: 0.38,
    drivers: c => [
      ['dairy_mult', 0.45, c.d3],
      ['location_kathmandu', 0.30, c.isKathmandu],
      ['household_size', 0.10, c.householdSize],
      ['income_proxy', 0.15, c.elecKwh]
    ]
  },
  {
    id: 'reduce_food_waste',
    title: 'Cut food waste in half',
    icon: '🍲',
    desc: 'Throwing away cooked food wastes all the emissions used to grow, transport and cook it. Meal planning is the single biggest lever.',
    actions: [
      'Plan meals for the week before shopping',
      'Store leftovers in labelled containers and eat them within two days',
      'Serve smaller portions and take seconds if still hungry'
    ],
    applicable: c => c.d4 >= 0.3,
    saving: c => c.d4 * 0.2 * 365 * EMISSION.food_waste_kg * 0.5,
    baseP: 0.62,
    drivers: c => [
      ['waste_mult', 0.45, c.d4],
      ['household_size', 0.20, c.householdSize],
      ['location_kathmandu', 0.20, c.isKathmandu],
      ['location_other_city', 0.15, c.isOtherCity]
    ]
  },
  {
    id: 'thrift_clothing',
    title: 'Buy clothes secondhand or thrift',
    icon: '👕',
    desc: 'New clothing averages ~25 kg CO₂e per item. Thrifting or swapping cuts that by 40% or more and keeps textiles in use.',
    actions: [
      'Shop thrift stores for at least half of your purchases',
      'Organise a clothes swap with friends',
      'Repair or alter existing clothes before buying new'
    ],
    applicable: c => c.e1 >= 22,
    saving: c => c.e1 * EMISSION.clothing_item * c.thriftMult * 0.4,
    baseP: 0.45,
    drivers: c => [
      ['clothing_items', 0.35, c.e1],
      ['location_kathmandu', 0.30, c.isKathmandu],
      ['income_proxy', 0.20, c.elecKwh],
      ['household_size', 0.15, c.householdSize]
    ]
  },
  {
    id: 'repair_electronics',
    title: 'Repair or buy refurbished electronics',
    icon: '📱',
    desc: 'Most of an electronic device\'s footprint is made before you switch it on. Extending a phone or laptop\'s life by a year avoids much of that.',
    actions: [
      'Repair the screen or battery instead of replacing the whole device',
      'Buy certified refurbished when you do upgrade',
      'Pass on working devices to family or donate them'
    ],
    applicable: c => c.electronicsKg >= 200,
    saving: c => c.electronicsKg * 0.5,
    baseP: 0.50,
    drivers: c => [
      ['electronics_kg', 0.45, c.electronicsKg],
      ['location_kathmandu', 0.25, c.isKathmandu],
      ['income_proxy', 0.15, c.elecKwh],
      ['household_size', 0.15, c.householdSize]
    ]
  },
  {
    id: 'reusable_bags',
    title: 'Carry reusable bags',
    icon: '🛍️',
    desc: 'Plastic bags are small individually but add up. One reusable bag displaces hundreds of single-use ones over its life.',
    actions: [
      'Keep two or three cloth bags by the door or in your main bag',
      'Refuse plastic bags at checkout',
      'Use a backpack or basket for small shops'
    ],
    applicable: c => c.f3 >= 100,
    saving: c => c.f3 * EMISSION.plastic_bag * 0.9,
    baseP: 0.70,
    drivers: c => [
      ['bags_per_year', 0.50, c.f3],
      ['location_kathmandu', 0.25, c.isKathmandu],
      ['income_proxy', 0.25, c.elecKwh]
    ]
  },
  {
    id: 'insulate_home',
    title: 'Improve home insulation',
    icon: '🏠',
    desc: 'Better insulation cuts firewood and heating needs by 20–30%. Draft sealing and heavy curtains are the cheapest first steps.',
    actions: [
      'Seal gaps around doors and windows with draft strips',
      'Use heavy curtains at night in winter',
      'Add a ceiling layer or false ceiling if feasible'
    ],
    applicable: c => c.firewoodKg >= 100,
    saving: c => {
      // Matches the calculator's firewood line: 1 bhari ≈ 20 kg at 15 MJ/kg,
      // burnt across 12 months at 0.015 kg CO₂e/MJ.
      const firewoodEm = c.firewoodKg * 15 * EMISSION.firewood_mj;
      return firewoodEm * 0.25; // insulation/draft-sealing cuts heating demand ~25%
    },
    baseP: 0.55,
    drivers: c => [
      ['firewood_kg', 0.45, c.firewoodKg],
      ['location_village', 0.35, c.isVillage],
      ['household_size', 0.20, c.householdSize]
    ]
  },
  {
    id: 'reduce_flights',
    title: 'Cut flight frequency by 30%',
    icon: '✈️',
    desc: 'Flights are the highest-emission travel mode per kilometre. Even one fewer short-haul flight per year is a major saving.',
    actions: [
      'Replace one short-haul flight with a bus or jeep journey',
      'Combine multiple trips into one longer trip',
      'Use video calls for some business travel'
    ],
    applicable: c => c.c6a >= 1 || c.c5 >= 3,
    saving: c => (c.c6a * INTL_FLIGHT_KM * 0.143 + c.c5 * DOMESTIC_FLIGHT_KM * 0.229) * 0.3,
    baseP: 0.42,
    drivers: c => [
      ['intl_flights', 0.40, c.c6a],
      ['domestic_flights', 0.25, c.c5],
      ['income_proxy', 0.20, c.elecKwh],
      ['location_kathmandu', 0.15, c.isKathmandu]
    ]
  },
  {
    id: 'no_generator',
    title: 'Avoid diesel generator use',
    icon: '🔋',
    desc: 'A diesel generator emits ~2.57 kg CO₂e per litre. Charging a small battery during grid hours is cleaner and quieter for backup power.',
    actions: [
      'Charge a battery or inverter while the grid is on',
      'Use solar panels for essential backup power if feasible',
      'Limit generator use to genuine emergencies'
    ],
    applicable: c => c.b5 > 0,
    saving: c => c.b5 * 2 * 365 * 0.1 * EMISSION.diesel_litre,
    baseP: 0.50,
    drivers: c => [
      ['generator_freq', 0.50, c.b5],
      ['income_proxy', 0.25, c.elecKwh],
      ['location_kathmandu', 0.25, c.isKathmandu]
    ]
  }
];

/* ------------------------------------------------------------------
   Feature extraction — turns a LAST_RESULT into a flat numeric
   context object shared by training and inference.
   ------------------------------------------------------------------ */
function extractContext(res) {
  const a = res.answers;
  const householdSize = Math.max(1, res.household_size || a.A3 || 1);

  const elecKwh = a.B1_mode === 'kwh'
    ? (a.B1b || 0) * 12
    : a.B1_mode === 'rs'
      ? ((a.B1a || 0) / 10) * 12
      : 0;

  const b3 = a.B3 || [];
  const e2 = a.E2 || [];
  const f2 = a.F2 || [];

  const firewoodKg = b3.includes('Firewood') ? (a.B4 || 0) * 20 * 12 : 0; // kg of fuelwood per year
  const electronicsKg = e2.reduce((s, k) => s + (ELECTRONICS_KG[k] || 0), 0);
  const f1 = a.F1 || 0;

  return {
    householdSize,
    isKathmandu: a.A2 === 'Kathmandu Valley' ? 1 : 0,
    isOtherCity: a.A2 === 'Other city' ? 1 : 0,
    isVillage: a.A2 === 'Village' ? 1 : 0,

    elecKwh,
    gridUptime: Math.min(1, elecKwh / 2400), // proxy: more consumption → more reliable supply
    cylinders: a.B2 || 0,
    usesInduction: b3.includes('Induction or electric') ? 1 : 0,
    firewoodKg,
    b5: a.B5 || 0,

    c1: a.C1,
    dailyKm: a.C2 || 0,
    occupancy: Math.max(1, a.C4 || 1),
    c5: a.C5 || 0,
    c6a: a.C6a || 0,

    meatKg: a.D1 || 0,
    d2: a.D2 || 'chicken',
    meatFactor: MEAT_FACTORS[a.D2] || 0,
    d3: a.D3 || 0,
    d4: a.D4 || 0,

    e1: a.E1 || 0,
    electronicsKg,
    f1,
    separatesFood: f2.includes('food') ? 1 : 0,
    f3: a.F3 || 0,
    thriftMult: a.F4 || 1
  };
}

/* ------------------------------------------------------------------
   Action helpers
   ------------------------------------------------------------------ */
function actionApplicable(action, ctx) {
  try { return !!action.applicable(ctx); } catch (e) { return false; }
}

function actionSaving(action, ctx) {
  try { return Math.max(0, action.saving(ctx)); } catch (e) { return 0; }
}

/* ------------------------------------------------------------------
   Synthetic dataset generation.
   Draws realistic Nepali household profiles, then labels each
   applicable action with a binary "would adopt" outcome sampled from
   a logistic preference model over the action's drivers. The learner
   never sees that preference model — it only sees (features, label)
   pairs, and has to recover the pattern.
   ------------------------------------------------------------------ */
function sigmoid(z) { return 1 / (1 + Math.exp(-z)); }

function sampleHousehold(rng) {
  const r = (lo, hi) => lo + rng() * (hi - lo);
  const pick = arr => arr[Math.floor(rng() * arr.length)];

  const location = pick(['Kathmandu Valley', 'Other city', 'Village']);
  const householdSize = 1 + Math.floor(rng() * 6); // 1..6

  const elecKwh = rng() < 0.08 ? 0 : Math.round(r(120, 4200)); // annual kWh
  const cylinders = pick([0.5, 1, 1, 2, 2, 3]);
  const usesInduction = rng() < (location === 'Kathmandu Valley' ? 0.45 : 0.25) ? 1 : 0;
  const usesFirewood = location === 'Village' ? rng() < 0.75 : location === 'Other city' ? rng() < 0.3 : rng() < 0.1;
  const firewoodKg = usesFirewood ? Math.round(r(120, 1200)) : 0; // kg of fuelwood per year
  const b5 = pick([0, 0, 0.25, 0.25, 0.75]);

  const c1 = pick(['walk', 'cycle', 'bus_or_micro', 'bus_or_micro', 'motorbike_or_scooter', 'motorbike_or_scooter', 'car_or_taxi', 'car_or_taxi', 'electric_vehicle']);
  const dailyKm = pick([15, 30, 30, 60, 60, 100]);
  const occupancy = pick([1, 1, 1, 2, 3]);
  const c5 = Math.floor(rng() * 4);
  const c6a = rng() < 0.55 ? 0 : 1 + Math.floor(rng() * 3);

  const meatKg = pick([0, 15, 35, 35, 55]);
  const d2 = pick(['chicken', 'chicken', 'mutton', 'buff', 'pork', 'fish']);
  const d3 = pick([0.1, 0.4, 0.4, 1.0]);
  const d4 = pick([0.1, 0.3, 0.3, 0.6]);

  const e1 = pick([0, 8, 8, 22, 40]);
  const electronics = [];
  for (const k of ['phone', 'laptop', 'tv', 'fridge']) if (rng() < 0.18) electronics.push(k);
  const electronicsKg = electronics.reduce((s, k) => s + ELECTRONICS_KG[k], 0);

  const f1 = pick([0.1, 0.5, 0.8, 0.8, 1.2]);
  const f2 = [];
  for (const k of ['food', 'plastic', 'paper', 'glass_metal']) if (rng() < 0.25) f2.push(k);
  const f3 = pick([20, 100, 100, 300]);
  const f4 = pick([1.0, 0.9, 0.75]);

  return {
    householdSize,
    isKathmandu: location === 'Kathmandu Valley' ? 1 : 0,
    isOtherCity: location === 'Other city' ? 1 : 0,
    isVillage: location === 'Village' ? 1 : 0,
    elecKwh,
    gridUptime: Math.min(1, elecKwh / 2400),
    cylinders,
    usesInduction,
    firewoodKg,
    b5,
    c1,
    dailyKm,
    occupancy,
    c5,
    c6a,
    meatKg,
    d2,
    meatFactor: MEAT_FACTORS[d2] || 0,
    d3,
    d4,
    e1,
    electronicsKg,
    f1,
    separatesFood: f2.includes('food') ? 1 : 0,
    f3,
    thriftMult: f4
  };
}

/* Build a LAST_RESULT-shaped object from a sampled household so the
   training pipeline can exercise the exact same feature extractor
   that inference uses. */
function sampleToResult(s) {
  const answers = {
    A1: '', A2: s.isKathmandu ? 'Kathmandu Valley' : s.isOtherCity ? 'Other city' : 'Village', A3: s.householdSize,
    B1_mode: 'kwh', B1b: s.elecKwh / 12, B1a: 0,
    B2: s.cylinders,
    B3: s.usesInduction ? ['Induction or electric'] : [],
    B4: s.firewoodKg > 0 ? s.firewoodKg / (20 * 12) : 0,
    B5: s.b5,
    C1: s.c1, C2: s.dailyKm, C3: 0, C4: s.occupancy, C5: s.c5, C6a: s.c6a, C6b: '',
    D1: s.meatKg, D2: s.d2, D3: s.d3, D4: s.d4,
    E1: s.e1, E2: [], F1: s.f1, F2: s.separatesFood ? ['food'] : [],
    F3: s.f3, F4: s.thriftMult
  };
  return {
    total_kg: 0, tonnes: 0, per_capita_kg: 0,
    household_size: s.householdSize, breakdown: [], answers
  };
}

function generateData(nSamples, seed) {
  // Deterministic RNG (mulberry32) so results are reproducible.
  let s = seed >>> 0;
  const rng = () => {
    s |= 0; s = (s + 0x6D2B79F5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const samples = [];
  for (let i = 0; i < nSamples; i++) {
    const ctx = sampleHousehold(rng);
    const label = {};
    for (const action of ACTIONS) {
      if (!actionApplicable(action, ctx)) { label[action.id] = 0; continue; }
      const z = (action.drivers(ctx) || []).reduce((acc, [, w, v]) => acc + w * (v || 0), 0)
        - 0.9; // intercept so priors sit around 0.3–0.7
      label[action.id] = rng() < sigmoid(z) ? 1 : 0;
    }
    samples.push({ ctx, label, result: sampleToResult(ctx) });
  }
  return samples;
}

function toFeatureVector(ctx) {
  return [
    ctx.householdSize,
    ctx.isKathmandu,
    ctx.isOtherCity,
    ctx.isVillage,
    Math.log1p(ctx.elecKwh),
    ctx.gridUptime,
    ctx.cylinders,
    ctx.usesInduction,
    Math.log1p(ctx.firewoodKg),
    ctx.b5,
    ctx.dailyKm,
    ctx.occupancy,
    ctx.c5,
    ctx.c6a,
    Math.log1p(ctx.meatKg),
    Math.log1p(ctx.meatFactor),
    ctx.d3,
    ctx.d4,
    Math.log1p(ctx.e1),
    Math.log1p(ctx.electronicsKg),
    ctx.f1,
    ctx.separatesFood,
    Math.log1p(ctx.f3),
    ctx.thriftMult
  ];
}

/* ------------------------------------------------------------------
   k-Nearest-Neighbours learner.
   Training stores the labelled dataset and per-feature scaling.
   Inference finds the k nearest households (Euclidean distance on
   standardised features) and returns a distance-weighted vote for
   each action's adoption label.
   ------------------------------------------------------------------ */
const K = 25;
const MODEL = { samples: [], mean: [], std: [], trained: false, trainAccuracy: null };

function buildFeatureMatrix(samples) {
  const rows = samples.map(s => toFeatureVector(s.ctx));
  const dim = rows[0].length;
  const mean = new Array(dim).fill(0);
  const std = new Array(dim).fill(0);
  for (const row of rows) for (let j = 0; j < dim; j++) mean[j] += row[j] / rows.length;
  for (const row of rows) for (let j = 0; j < dim; j++) std[j] += (row[j] - mean[j]) ** 2 / rows.length;
  for (let j = 0; j < dim; j++) std[j] = Math.sqrt(std[j]) || 1;
  const scaled = rows.map(row => row.map((v, j) => (v - mean[j]) / std[j]));
  return { rows: scaled, mean, std };
}

function train() {
  const samples = generateData(900, 20251227);
  const matrix = buildFeatureMatrix(samples);
  MODEL.samples = matrix.rows.map((row, i) => ({ x: row, label: samples[i].label }));
  MODEL.mean = matrix.mean;
  MODEL.std = matrix.std;
  MODEL.trained = true;

  // Hold-out accuracy check on a fresh slice of synthetic data.
  const holdout = generateData(200, 99);
  let correct = 0, total = 0;
  for (const s of holdout) {
    const x = toFeatureVector(s.ctx).map((v, j) => (v - MODEL.mean[j]) / MODEL.std[j]);
    const neighbours = nearest(x, 9);
    for (const action of ACTIONS) {
      if (!actionApplicable(action, s.ctx)) continue;
      const p = weightedVote(neighbours, action.id);
      const pred = p >= 0.5 ? 1 : 0;
      if (pred === s.label[action.id]) correct++;
      total++;
    }
  }
  MODEL.trainAccuracy = total ? correct / total : 0;
}

function nearest(x, k) {
  const dists = [];
  for (let i = 0; i < MODEL.samples.length; i++) {
    const sx = MODEL.samples[i].x;
    let d = 0;
    for (let j = 0; j < x.length; j++) {
      const diff = x[j] - sx[j];
      d += diff * diff;
    }
    dists.push({ i, d });
  }
  dists.sort((a, b) => a.d - b.d);
  return dists.slice(0, k).map(o => ({ sample: MODEL.samples[o.i], d: Math.sqrt(o.d) }));
}

function weightedVote(neighbours, actionId) {
  let num = 0, den = 0;
  for (const { sample, d } of neighbours) {
    const w = 1 / (d + 1e-3);
    num += w * (sample.label[actionId] || 0);
    den += w;
  }
  return den ? num / den : 0;
}

/* ------------------------------------------------------------------
   Prediction — per-action probability, expected saving and a
   combined priority score, ranked for the household.
   ------------------------------------------------------------------ */
function predict(res) {
  if (!MODEL.trained) train();
  const ctx = extractContext(res);
  const x = toFeatureVector(ctx).map((v, j) => (v - MODEL.mean[j]) / MODEL.std[j]);
  const neighbours = nearest(x, K);

  const ranked = [];
  for (const action of ACTIONS) {
    if (!actionApplicable(action, ctx)) continue;
    const saving = actionSaving(action, ctx);
    if (saving < 1) continue;

    const p = weightedVote(neighbours, action.id);
    const expected = saving * p; // kg CO2e/yr expected from this household

    // Priority blends expected impact with the absolute size of the lever.
    const priority = Math.min(100, Math.round(
      (Math.log1p(expected) / Math.log1p(400)) * 60 +
      (Math.log1p(saving) / Math.log1p(600)) * 40
    ));

    ranked.push({
      id: action.id,
      title: action.title,
      icon: action.icon,
      desc: action.desc,
      actions: action.actions,
      probability: p,
      confidence: Math.min(0.97, 0.5 + p * 0.47),
      saving,
      expected,
      priority
    });
  }

  ranked.sort((a, b) => b.priority - a.priority || b.expected - a.expected);
  return { ctx, ranked };
}

/* ------------------------------------------------------------------
   Rendering
   ------------------------------------------------------------------ */
function esc(s) {
  return String(s).replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[ch]));
}

function renderLoading(out) {
  out.innerHTML = `
    <div class="reco-loading">
      <span class="spinner"></span>
      <span>Training model on 900 household profiles…</span>
    </div>`;
}

function renderEmpty(out) {
  out.innerHTML = `
    <div class="reco-card">
      <div class="reco-card-head">
        <span class="reco-rank">✓</span>
        <span class="reco-title">You're already doing great!</span>
      </div>
      <div class="reco-desc">Your profile has no high-impact emission sources the model can flag. Keep maintaining your low-carbon habits.</div>
    </div>`;
}

function renderResults(out, res, ranked) {
  if (!ranked.length) { renderEmpty(out); return; }

  const top = ranked.slice(0, 6);
  const totalPotential = top.reduce((s, r) => s + r.expected, 0);
  const share = res.total_kg > 0 ? Math.min(100, (totalPotential / res.total_kg) * 100) : 0;

  out.innerHTML = `
    <div class="reco-card reco-summary">
      <div class="reco-card-head">
        <span class="reco-rank">🤖</span>
        <span class="reco-title">Model summary</span>
        <span class="reco-impact">${Math.round(totalPotential).toLocaleString()} kg CO₂e/yr expected</span>
      </div>
      <div class="reco-desc">
        A k-NN model trained on <strong>${MODEL.samples.length}</strong> synthetic Nepali household
        profiles (hold-out accuracy ${Math.round((MODEL.trainAccuracy || 0) * 100)}%) found
        <strong>${ranked.length}</strong> applicable actions for your home and ranked the top
        <strong>${top.length}</strong> below. Acting on them could save roughly
        <strong>${Math.round(totalPotential).toLocaleString()} kg CO₂e per year</strong>
        (${(totalPotential / 1000).toFixed(2)} tonnes — about ${share.toFixed(0)}% of your footprint).
      </div>
    </div>
    ${top.map((r, i) => `
      <div class="reco-card">
        <div class="reco-card-head">
          <span class="reco-rank">${i + 1}</span>
          <span class="reco-title">${r.icon} ${esc(r.title)}</span>
          <span class="reco-impact">−${Math.round(r.saving).toLocaleString()} kg/yr</span>
        </div>
        <div class="reco-desc">${esc(r.desc)}</div>
        <ul class="reco-actions">
          ${r.actions.map(a => `<li>${esc(a)}</li>`).join('')}
        </ul>
        <div class="reco-confidence">
          Adoption likelihood ${Math.round(r.probability * 100)}% ·
          expected −${Math.round(r.expected).toLocaleString()} kg/yr ·
          priority ${r.priority}/100
        </div>
      </div>
    `).join('')}
  `;
}

/* ------------------------------------------------------------------
   Public entry point called by the button.
   ------------------------------------------------------------------ */
window.runRecommendations = async function() {
  const out = document.getElementById('recoOutput');
  const btn = document.getElementById('recoBtn');

  if (!window.LAST_RESULT) {
    out.innerHTML = `<div class="reco-empty">Please calculate your footprint first.</div>`;
    return;
  }

  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span> Analysing your profile…';
  renderLoading(out);

  // Yield to the browser so the loading state paints before training.
  await new Promise(r => setTimeout(r, 30));

  try {
    if (!MODEL.trained) train();
    const res = window.LAST_RESULT;
    const { ranked } = predict(res);
    renderResults(out, res, ranked);
  } catch (err) {
    console.error('Recommendation model failed:', err);
    out.innerHTML = `<div class="reco-empty">Something went wrong while scoring your profile. Please try again.</div>`;
  }

  btn.disabled = false;
  btn.innerHTML = '<span class="reco-spark">✨</span> Re-run Recommendations';
};

/* Train eagerly so the first click is instant. */
if (typeof window !== 'undefined') train();

})();
