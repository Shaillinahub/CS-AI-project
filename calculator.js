/* =========================================================
   calculator.js — Emission math + tier logic
   Exposes globals used by index.html inline scripts.
   ========================================================= */

const FACTORS = {
  electricity_kwh: 0.20705,
  lpg_litre: 1.55713,
  petrol_litre: 2.06916,
  diesel_litre: 2.57082,
  firewood_mj: 0.015,
  biogas_kwh: 0.18296,
  kerosene_kwh: 0.24683,
  domestic_flight_km: 0.229,
  intl_flight_km: 0.143,
  bus_km: 0.103,
  motorbike_km: 0.113,
  car_km: 0.17,
  ev_kwh_per_km: 0.15,
  milk_kg: 3.2,
  food_waste_kg: 2.5,
  plastic_bag: 0.033,
  clothing_item: 25
};

const LPG_CYLINDER_LITRES = 27.8;
const FUEL_PRICE_RS = 175;
const DOMESTIC_FLIGHT_KM = 200;
const INTL_FLIGHT_KM = 2500;

/* World / comparison benchmarks (per-capita, kg CO2e/yr) */
const BENCHMARKS = {
  world_avg: 4400,        // ~4.4 t CO2e per person (Our World in Data, 2023)
  nepal_avg: 500,         // ~0.5 t per person
  uk_avg: 5600,           // ~5.6 t per person
  paris_target: 2300      // ~2.3 t per person by 2030 (1.5°C pathway)
};

/* ---- Step navigation (shared state) ---- */
const STEP_TITLES = ['About you', 'Home energy', 'Travel', 'Food', 'Shopping', 'Waste'];
let currentStep = 0;

function showStep(n) {
  const panels = document.querySelectorAll('.panel');
  panels.forEach((p, i) => p.classList.toggle('active', i === n));
  currentStep = n;
  const pct = Math.round(((n + 1) / panels.length) * 100);
  document.getElementById('progressFill').style.width = pct + '%';
  document.getElementById('progressPercent').textContent = pct + '%';
  document.getElementById('progressLabel').textContent =
    `Step ${n + 1} of ${panels.length} · ${STEP_TITLES[n]}`;
  if (typeof stepHue !== 'undefined') stepHue = 180 + n * 18;
  window.scrollTo({ top: 0, behavior: 'smooth' });
}
function nextStep() { if (currentStep < 5) showStep(currentStep + 1); }
function prevStep() { if (currentStep > 0) showStep(currentStep - 1); }

/* ---- Conditional UI ---- */
function toggleElectricityFields() {
  const mode = document.getElementById('B1_mode').value;
  document.getElementById('B1_kwh_wrap').classList.toggle('hidden', mode !== 'kwh');
  document.getElementById('B1_rs_wrap').classList.toggle('hidden', mode !== 'rs');
}
document.getElementById('B3_group').addEventListener('change', function() {
  const checked = Array.from(this.querySelectorAll('input:checked')).map(c => c.value);
  document.getElementById('B4_wrap').classList.toggle('hidden', !checked.includes('Firewood'));
});
function wireNoneExclusivity(groupId, noneValue) {
  const group = document.getElementById(groupId);
  group.querySelectorAll('input').forEach(cb => {
    cb.addEventListener('change', function() {
      if (this.value === noneValue && this.checked) {
        group.querySelectorAll('input').forEach(o => { if (o !== this) o.checked = false; });
      } else if (this.value !== noneValue && this.checked) {
        const noneCb = group.querySelector(`input[value="${noneValue}"]`);
        if (noneCb) noneCb.checked = false;
      }
    });
  });
}
wireNoneExclusivity('B3_group', 'None');
wireNoneExclusivity('E2_group', 'none');
wireNoneExclusivity('F2_group', 'none');

/* ---- Main calculation ---- */
/* Stores the last result in window.LAST_RESULT for the recommender. */
function calculateFootprint() {
  const breakdown = [];
  let total = 0;

  let householdSize = parseFloat(document.getElementById('A3').value) || 1;
  if (householdSize < 1) householdSize = 1;

  // B1 electricity
  const b1mode = document.getElementById('B1_mode').value;
  let annualKwh = 0;
  if (b1mode === 'kwh') annualKwh = (parseFloat(document.getElementById('B1b').value) || 0) * 12;
  else if (b1mode === 'rs') annualKwh = ((parseFloat(document.getElementById('B1a').value) || 0) / 10) * 12;
  const elecEm = annualKwh * FACTORS.electricity_kwh;
  total += elecEm; breakdown.push({ key: 'electricity', name: 'Electricity', val: elecEm });

  // B2 LPG
  const cylinders = parseFloat(document.getElementById('B2').value) || 0;
  const lpgEm = cylinders * LPG_CYLINDER_LITRES * FACTORS.lpg_litre;
  total += lpgEm; breakdown.push({ key: 'lpg', name: 'LPG', val: lpgEm });

  // B3/B4 other fuels
  const b3checked = Array.from(document.querySelectorAll('#B3_group input:checked')).map(c => c.value);
  if (b3checked.includes('Firewood')) {
    const bhariMonth = parseFloat(document.getElementById('B4').value) || 0;
    const firewoodEm = bhariMonth * 20 * 15 * 12 * FACTORS.firewood_mj;
    total += firewoodEm; breakdown.push({ key: 'firewood', name: 'Firewood', val: firewoodEm });
  }
  if (b3checked.includes('Biogas')) breakdown.push({ key: 'biogas', name: 'Biogas (no qty input)', val: 0 });
  if (b3checked.includes('Kerosene')) breakdown.push({ key: 'kerosene', name: 'Kerosene (no qty input)', val: 0 });
  if (b3checked.includes('Induction or electric')) breakdown.push({ key: 'induction', name: 'Induction/electric (see electricity)', val: 0 });

  // B5 generator
  const genMult = parseFloat(document.getElementById('B5').value) || 0;
  const genEm = genMult * 2 * 365 * 0.1 * FACTORS.diesel_litre;
  total += genEm; breakdown.push({ key: 'generator', name: 'Generator (diesel)', val: genEm });

  // C1 + C2 commute
  const c1mode = document.getElementById('C1').value;
  const dailyKm = parseFloat(document.getElementById('C2').value) || 0;
  const occupancy = parseFloat(document.getElementById('C4').value) || 1;
  const annualKm = dailyKm * 365;
  let travelEm = 0;
  if (c1mode === 'bus_or_micro') travelEm = annualKm * FACTORS.bus_km / occupancy;
  else if (c1mode === 'motorbike_or_scooter') travelEm = annualKm * FACTORS.motorbike_km / occupancy;
  else if (c1mode === 'car_or_taxi') travelEm = annualKm * FACTORS.car_km / occupancy;
  else if (c1mode === 'electric_vehicle') travelEm = annualKm * FACTORS.ev_kwh_per_km * FACTORS.electricity_kwh / occupancy;
  total += travelEm; breakdown.push({ key: 'commute', name: 'Daily commute', val: travelEm });

  // C3 fuel spend
  const weeklyRs = parseFloat(document.getElementById('C3').value) || 0;
  const fuelEm = ((weeklyRs * 52) / FUEL_PRICE_RS) * FACTORS.petrol_litre;
  total += fuelEm; breakdown.push({ key: 'fuel_spend', name: 'Petrol/diesel spend', val: fuelEm });

  // C5 domestic flights
  const domFlights = parseFloat(document.getElementById('C5').value) || 0;
  const domEm = domFlights * DOMESTIC_FLIGHT_KM * FACTORS.domestic_flight_km;
  total += domEm; breakdown.push({ key: 'domestic_flights', name: 'Domestic flights', val: domEm });

  // C6 international flights
  const intlFlights = parseFloat(document.getElementById('C6a').value) || 0;
  const intlEm = intlFlights * INTL_FLIGHT_KM * FACTORS.intl_flight_km;
  total += intlEm; breakdown.push({ key: 'intl_flights', name: 'International flights', val: intlEm });

  // D1 + D2 meat
  const meatKgAnnual = parseFloat(document.getElementById('D1').value) || 0;
  const meatType = document.getElementById('D2').value;
  const meatFactors = { chicken: 6, mutton: 24, buff: 60, pork: 7, fish: 5.6 };
  const meatEm = meatKgAnnual * (meatFactors[meatType] || 0);
  total += meatEm; breakdown.push({ key: 'meat', name: 'Meat consumption', val: meatEm });

  // D3 dairy
  const dairyMult = parseFloat(document.getElementById('D3').value) || 0;
  const dairyEm = dairyMult * 0.5 * 365 * FACTORS.milk_kg;
  total += dairyEm; breakdown.push({ key: 'dairy', name: 'Dairy (milk/curd/paneer)', val: dairyEm });

  // D4 food waste
  const wasteMult = parseFloat(document.getElementById('D4').value) || 0;
  const foodWasteEm = wasteMult * 0.2 * 365 * FACTORS.food_waste_kg;
  total += foodWasteEm; breakdown.push({ key: 'food_waste', name: 'Food waste', val: foodWasteEm });

  // E1 clothing
  const clothingItems = parseFloat(document.getElementById('E1').value) || 0;
  const thriftMult = parseFloat(document.getElementById('F4').value) || 1;
  const clothingEm = clothingItems * FACTORS.clothing_item * thriftMult;
  total += clothingEm; breakdown.push({ key: 'clothing', name: 'Clothing & shoes', val: clothingEm });

  // E2 electronics
  const electronicsFactors = { phone: 85, laptop: 300, tv: 400, fridge: 500 };
  let elecItemsEm = 0;
  document.querySelectorAll('#E2_group input:checked').forEach(cb => {
    if (cb.value !== 'none' && electronicsFactors[cb.value]) elecItemsEm += electronicsFactors[cb.value];
  });
  total += elecItemsEm; breakdown.push({ key: 'electronics', name: 'Electronics', val: elecItemsEm });

  // F1 waste disposal
  const disposalFactor = parseFloat(document.getElementById('F1').value) || 0;
  const annualWasteKg = 0.5 * householdSize * 365;
  const f2checked = Array.from(document.querySelectorAll('#F2_group input:checked'))
    .map(c => c.value).filter(v => v !== 'none');
  const recyclingCredit = 1 - (f2checked.length * 0.1);
  const wasteEm = annualWasteKg * disposalFactor * Math.max(recyclingCredit, 0.5);
  total += wasteEm; breakdown.push({ key: 'waste_disposal', name: 'Household waste disposal', val: wasteEm });

  // F3 plastic bags
  const bagsPerYear = parseFloat(document.getElementById('F3').value) || 0;
  const bagEm = bagsPerYear * FACTORS.plastic_bag;
  total += bagEm; breakdown.push({ key: 'plastic_bags', name: 'Plastic bags', val: bagEm });

  /* ---- Save result for recommender ---- */
  const perCapita = total / householdSize;
  window.LAST_RESULT = {
    total_kg: total,
    tonnes: total / 1000,
    per_capita_kg: perCapita,
    household_size: householdSize,
    breakdown,
    answers: collectAnswers()
  };

  /* ---- Render ---- */
  renderResult(window.LAST_RESULT);
}

function collectAnswers() {
  return {
    A1: document.getElementById('A1').value,
    A2: document.getElementById('A2').value,
    A3: parseInt(document.getElementById('A3').value, 10) || 1,
    B1_mode: document.getElementById('B1_mode').value,
    B1b: parseFloat(document.getElementById('B1b').value) || 0,
    B1a: parseFloat(document.getElementById('B1a').value) || 0,
    B2: parseFloat(document.getElementById('B2').value) || 0,
    B3: Array.from(document.querySelectorAll('#B3_group input:checked')).map(c => c.value),
    B4: parseFloat(document.getElementById('B4').value) || 0,
    B5: parseFloat(document.getElementById('B5').value) || 0,
    C1: document.getElementById('C1').value,
    C2: parseFloat(document.getElementById('C2').value) || 0,
    C3: parseFloat(document.getElementById('C3').value) || 0,
    C4: parseFloat(document.getElementById('C4').value) || 1,
    C5: parseFloat(document.getElementById('C5').value) || 0,
    C6a: parseFloat(document.getElementById('C6a').value) || 0,
    C6b: document.getElementById('C6b').value,
    D1: parseFloat(document.getElementById('D1').value) || 0,
    D2: document.getElementById('D2').value,
    D3: parseFloat(document.getElementById('D3').value) || 0,
    D4: parseFloat(document.getElementById('D4').value) || 0,
    E1: parseFloat(document.getElementById('E1').value) || 0,
    E2: Array.from(document.querySelectorAll('#E2_group input:checked')).map(c => c.value),
    F1: parseFloat(document.getElementById('F1').value) || 0,
    F2: Array.from(document.querySelectorAll('#F2_group input:checked')).map(c => c.value),
    F3: parseFloat(document.getElementById('F3').value) || 0,
    F4: parseFloat(document.getElementById('F4').value) || 1
  };
}

function renderResult(res) {
  document.getElementById('totalKg').textContent = Math.round(res.total_kg).toLocaleString();
  document.getElementById('totalTonnes').textContent = res.tonnes.toFixed(2);
  document.getElementById('perCapita').textContent = Math.round(res.per_capita_kg).toLocaleString();

  /* ---- Tier card: RED if above world average (per-capita) ---- */
  const perCap = res.per_capita_kg;
  const card = document.getElementById('tierCard');
  const icon = document.getElementById('tierIcon');
  const title = document.getElementById('tierTitle');
  const sub = document.getElementById('tierSub');

  card.className = 'tier-card';
  let tier;
  if (perCap <= BENCHMARKS.nepal_avg) {
    tier = 'tier-low'; card.classList.add('tier-low');
    icon.textContent = '🌱';
    title.textContent = 'Low impact — below Nepal average';
    sub.textContent = `Your per-capita footprint (${Math.round(perCap)} kg) is below Nepal's average (${BENCHMARKS.nepal_avg} kg).`;
  } else if (perCap <= BENCHMARKS.paris_target) {
    tier = 'tier-moderate'; card.classList.add('tier-moderate');
    icon.textContent = '🌍';
    title.textContent = 'Moderate impact — near Paris target';
    sub.textContent = `Your per-capita footprint (${Math.round(perCap)} kg) is within the 2030 Paris-aligned budget (${BENCHMARKS.paris_target} kg).`;
  } else if (perCap <= BENCHMARKS.world_avg) {
    tier = 'tier-high'; card.classList.add('tier-high');
    icon.textContent = '⚠️';
    title.textContent = 'High impact — above Paris target';
    sub.textContent = `Your per-capita footprint (${Math.round(perCap)} kg) exceeds the 2030 Paris-aligned budget (${BENCHMARKS.paris_target} kg) but is below the world average (${BENCHMARKS.world_avg} kg).`;
  } else {
    tier = 'tier-very-high'; card.classList.add('tier-very-high');
    icon.textContent = '🚨';
    title.textContent = 'RED CARD — Above world average!';
    sub.textContent = `Your per-capita footprint (${Math.round(perCap)} kg) is ABOVE the world average (${BENCHMARKS.world_avg} kg). Take action now — see recommendations below.`;
  }

  /* ---- Breakdown bars ---- */
  const maxVal = Math.max(...res.breakdown.map(b => b.val), 1);
  const bd = document.getElementById('breakdown');
  bd.innerHTML = '<div style="font-weight:700;color:#0f2740;margin-bottom:8px;">Emission breakdown</div>' +
    res.breakdown
      .filter(b => b.val > 0 || b.name.includes('no qty'))
      .sort((a, b) => b.val - a.val)
      .map(b => {
        const pct = Math.max((b.val / maxVal) * 100, 0.5);
        return `<div class="breakdown-item">
          <div style="flex:1;">
            <span class="name">${b.name}</span>
            <div class="bar-wrap"><div class="bar-fill" style="width:${pct}%"></div></div>
          </div>
          <span class="val" style="margin-left:12px;">${Math.round(b.val).toLocaleString()} kg</span>
        </div>`;
      }).join('');

  document.getElementById('noteBox').innerHTML =
    `<strong>Method:</strong> UK DEFRA 2025 emission factors (IPCC AR5 GWP-100). ` +
    `Electricity ${FACTORS.electricity_kwh} kg CO₂e/kWh · LPG ${FACTORS.lpg_litre} kg CO₂e/L · ` +
    `Petrol ${FACTORS.petrol_litre} kg CO₂e/L · Diesel ${FACTORS.diesel_litre} kg CO₂e/L. ` +
    `Household size: <strong>${res.household_size}</strong> person(s). ` +
    `Benchmarks (per-capita kg CO₂e/yr): Nepal ${BENCHMARKS.nepal_avg} · Paris target ${BENCHMARKS.paris_target} · World ${BENCHMARKS.world_avg} · UK ${BENCHMARKS.uk_avg}.`;

  /* ---- Reset reco output ---- */
  const recoOut = document.getElementById('recoOutput');
  recoOut.innerHTML = '';
  const recoBtn = document.getElementById('recoBtn');
  recoBtn.disabled = false;
  recoBtn.innerHTML = '<span class="reco-spark">✨</span> Get ML-Based Recommendations';

  const rp = document.getElementById('resultPanel');
  rp.classList.add('show');
  rp.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/* ---- Reset ---- */
function resetForm() {
  document.getElementById('carbonForm').reset();
  document.getElementById('A3').value = 1;
  document.getElementById('B1_mode').value = 'kwh';
  toggleElectricityFields();
  document.getElementById('B4_wrap').classList.add('hidden');
  document.getElementById('B2').value = '1';
  document.getElementById('B5').value = '0';
  document.getElementById('C2').value = '30';
  document.getElementById('C4').value = '1';
  document.getElementById('D1').value = '35';
  document.getElementById('D2').value = 'chicken';
  document.getElementById('D3').value = '0.4';
  document.getElementById('D4').value = '0.3';
  document.getElementById('E1').value = '8';
  document.getElementById('F1').value = '0.8';
  document.getElementById('F3').value = '100';
  document.getElementById('F4').value = '0.9';
  document.getElementById('resultPanel').classList.remove('show');
  document.getElementById('recoOutput').innerHTML = '';
  document.getElementById('recoBtn').disabled = false;
  document.getElementById('recoBtn').innerHTML = '<span class="reco-spark">✨</span> Get ML-Based Recommendations';
  window.LAST_RESULT = null;
  showStep(0);
}

/* ---- Init ---- */
window.addEventListener('load', () => showStep(0));