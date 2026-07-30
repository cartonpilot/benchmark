#!/usr/bin/env node
/**
 * Reproduces the packing benchmark published at https://cartonpilot.com
 *
 * Runs every order profile in data/scenarios.json twice against the public
 * CartonPilot API - once with the `first-fit` baseline packer and once with
 * `cartonpilot-ultra` - then prices both outcomes at published FedEx and UPS
 * Ground list rates for zone 5.
 *
 *   CARTONPILOT_API_KEY=sk_... node run.mjs
 *
 * A free API key is enough: every algorithm is available on every plan, and
 * the whole run costs well under the free tier's monthly item allowance.
 */

import fs from 'fs';

const API = process.env.CARTONPILOT_API_URL || 'https://cartonpilot.com/api/v1/shipping-optimize';
const KEY = process.env.CARTONPILOT_API_KEY;
const BASELINE = 'first-fit';
const CANDIDATE = 'cartonpilot-ultra';

if (!KEY) {
  console.error('Set CARTONPILOT_API_KEY. Get a free key at https://cartonpilot.com/register');
  process.exit(1);
}

const boxes = JSON.parse(fs.readFileSync(new URL('./data/boxes.json', import.meta.url)));
const scenarios = JSON.parse(fs.readFileSync(new URL('./data/scenarios.json', import.meta.url)));
const rates = JSON.parse(fs.readFileSync(new URL('./data/rates-zone5.json', import.meta.url)));

const round = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

/** Published list rate for a parcel's billable weight, clamped to the table. */
function rateFor(carrier, billableLbs) {
  const lbs = Math.max(1, Math.min(rates.maxBillableLbs, Math.ceil(billableLbs)));
  return rates[carrier][lbs - 1];
}

async function optimize(algorithm, items) {
  const res = await fetch(API, {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      boxes,
      items,
      options: { algorithm, dimDivisor: rates.dimDivisor, allowRotation: true },
    }),
  });
  const body = await res.json();
  if (!res.ok) {
    throw new Error(`${algorithm}: ${res.status} ${body?.error?.code || ''} ${body?.error?.message || JSON.stringify(body).slice(0, 200)}`);
  }
  return body.data ?? body;
}

/** Parcels, corrugated cost and carrier cost for one packing outcome. */
function score(result) {
  const shipments = result.shipments || [];
  let boxCost = 0;
  let fedex = 0;
  let ups = 0;
  for (const s of shipments) {
    const box = boxes.find(b => b.id === (s.box?.id ?? s.boxId));
    boxCost += box?.cost ?? 0;
    const billable = s.billing?.billableWeight;
    if (billable == null) throw new Error('response missing billing.billableWeight - is dimDivisor set?');
    fedex += rateFor('fedex', billable);
    ups += rateFor('ups', billable);
  }
  return { parcels: shipments.length, boxCost, fedex, ups };
}

const rows = [];
const totals = {
  baseline: { parcels: 0, boxCost: 0, fedex: 0, ups: 0 },
  candidate: { parcels: 0, boxCost: 0, fedex: 0, ups: 0 },
};

for (const sc of scenarios) {
  const [b, c] = [await optimize(BASELINE, sc.items), await optimize(CANDIDATE, sc.items)];
  const bs = score(b);
  const cs = score(c);
  for (const k of Object.keys(totals.baseline)) {
    totals.baseline[k] += bs[k];
    totals.candidate[k] += cs[k];
  }
  rows.push({ scenario: sc.name, baseline: bs, candidate: cs });
  console.log(
    `${sc.name.padEnd(26)} parcels ${bs.parcels} -> ${cs.parcels}   ` +
    `fedex $${round(bs.fedex).toFixed(2)} -> $${round(cs.fedex).toFixed(2)}`
  );
}

const pct = (before, after) => (before === 0 ? 0 : round(((before - after) / before) * 100, 1));

const summary = {
  generatedAt: new Date().toISOString(),
  api: API,
  baselineAlgorithm: BASELINE,
  candidateAlgorithm: CANDIDATE,
  zone: rates.zone,
  dimDivisor: rates.dimDivisor,
  scenarioCount: scenarios.length,
  boxCount: boxes.length,
  baselineParcels: totals.baseline.parcels,
  optimizedParcels: totals.candidate.parcels,
  parcelReductionPct: pct(totals.baseline.parcels, totals.candidate.parcels),
  boxCost: { baseline: round(totals.baseline.boxCost), optimized: round(totals.candidate.boxCost) },
  carrier: {
    baseline: { fedex: round(totals.baseline.fedex), ups: round(totals.baseline.ups) },
    optimized: { fedex: round(totals.candidate.fedex), ups: round(totals.candidate.ups) },
    savedPctFedex: pct(totals.baseline.fedex, totals.candidate.fedex),
    savedPctUps: pct(totals.baseline.ups, totals.candidate.ups),
  },
  sources: rates.sources,
  rows,
};

fs.writeFileSync(new URL('./results/results.json', import.meta.url), JSON.stringify(summary, null, 2) + '\n');

console.log('\n--- totals ---');
console.log(`parcels        ${summary.baselineParcels} -> ${summary.optimizedParcels}  (${summary.parcelReductionPct}% fewer)`);
console.log(`FedEx Ground   $${summary.carrier.baseline.fedex} -> $${summary.carrier.optimized.fedex}  (${summary.carrier.savedPctFedex}% lower)`);
console.log(`UPS Ground     $${summary.carrier.baseline.ups} -> $${summary.carrier.optimized.ups}  (${summary.carrier.savedPctUps}% lower)`);
console.log(`box material   $${summary.boxCost.baseline} -> $${summary.boxCost.optimized}`);
console.log('\nwrote results/results.json');
