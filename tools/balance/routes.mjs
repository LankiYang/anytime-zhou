// Same route and greedy, grid-aware pickup order on both revisions.
// No walking, enemies, vendor purchases or real user profiles.
import { pathToFileURL } from 'node:url'
import { economy } from './audit.mjs'
import { raidProgress } from '../../src/rules.js'
import { evacuation } from '../../src/content/raidBalance.js'
import { currentMap } from '../../src/content/maps/index.js'
import { loadProfile } from '../../src/application/profile.js'
import { newPlayer } from '../../src/simulation/player.js'
import { items, personal, transfer, storeLoot, worth } from '../../src/cargo.js'
import { openContainer, advanceSearch } from '../../src/simulation/loot.js'
import { dispatch, loadCases, stream } from '../../src/dispatch.js'
import { STEP } from '../../src/simulation/timing.js'

const points = [1, 3, 5, 8]
const cuts = evacuation.steps.map(step => step.value)
const round = n => Number(n.toFixed(3))
// Evaluate the option of securing items at a decision point without
// changing later pickups, or relying on the order of future drops.
function packSafe(p) {
  const copy = { ...p, bag: p.bag.slice(), secured: [],
    layout: { bag: p.layout.bag.slice(), secured: [] } }
  const [bag,,,safe] = personal(copy)
  const places = p.bag.map((id, i) => {
    const pos = p.layout.bag[i]
    return { pos, density: worth([id], [pos]) / items[id][2] }
  }).sort((a, b) => b.density - a.density)
  for (const { pos } of places) {
    if (!transfer(bag, copy.layout.bag.indexOf(pos), safe)) continue
    if (copy.secured.length >= safe.cols * safe.rows) break
  }
  return raidProgress(copy)
}
function summarize(list, kit) {
  const sorted = list.map(row=>row.value).sort((a,b)=>a-b)
  const mean = k => round(list.reduce((s, row) => s+row[k], 0) / list.length)
  return {
    n: list.length,
    p10: sorted[Math.floor(list.length * .1)],
    median: sorted[Math.floor(list.length * .5)],
    p90: sorted[Math.floor(list.length * .9)],
    reached: cuts.map((_, i) => round(list.filter(r => r.level > i).length / list.length)),
    meanGoods: mean('value'),
    meanProtected: mean('secured'),
    meanAwardAfterProtection: mean('protectedAward'),
    reducedAward: round(list.filter(row => row.protectedAward < row.award).length / list.length),
    coversReplacement: kit.map(({fromEmpty}) => round(list.filter(r => r.secured > fromEmpty).length / list.length)),
    meanAward: mean('award'),
    meanItems: mean('items'),
    meanSeconds: mean('time'),
    threeItems: round(list.filter(row => row.items >= 3).length / list.length),
  }
}

function orderAt(p, safes) {
  const nearby = currentMap.containers.map((c, i) => ({ ...c, i, d: Math.hypot(c.x-p.x, c.z-p.z) }))
    .sort((a,b) => a.d - b.d)
  const order = nearby.filter(c => c.base === 0 && !['机密箱','保险箱'].includes(c.name))
  // Choose by geography only, before generating loot, even if a safe is empty.
  if (safes) order.splice(3, 0, ...nearby.filter(c => c.name === '保险箱').slice(0, 2))
  return order.slice(0, points.at(-1)).map(c => c.i)
}

export function routes(samples = 1000, seed = 61214, safes = false) {
  if (!Number.isSafeInteger(samples) || samples < 1) throw Error('样本数须为正整数')
  const rng = stream(seed)
  const { profile } = loadProfile()
  const { kit, ammo } = economy()
  const entries = currentMap.entries.map(p => ({
    name:p.name,
    order: orderAt(p, safes),
    results: Object.fromEntries(points.map(n=>[n,[]])),
  }))
  for (let i=0; i<samples; i++) {
    const boxes = loadCases(currentMap.containers,dispatch(Math.floor(rng()*4294967296)))
    for (const {order, results} of entries) {
      const p = newPlayer(profile)
      let ticks = 0
      for (const [index, id] of order.entries()) {
        const box = {...boxes[id], contents:boxes[id].contents.slice()}
        if (box.contents.length) p.siteSearches++
        openContainer(box)
        while (box.revealed < box.contents.length) {
          const scan = advanceSearch(box,STEP)
          ticks++
          if (scan.id) storeLoot(p,scan.id)
        }
        if (results[index+1]) {
          const { exposed: value, level, award } = raidProgress(p)
          const { safe: secured, award: protectedAward, exposed } = packSafe(p)
          if (exposed + secured !== value || protectedAward > award) throw Error('分装前后货值或撤离奖金异常')
          results[index+1].push({ value, secured, items: p.bag.length, time: ticks * STEP,
            level, award, protectedAward })
        }
      }
    }
  }
  const overall = Object.fromEntries(points.map(n=>[n,summarize(entries.flatMap(e=>e.results[n]), kit)]))
  // Risk sensitivity, not a forecast. Net per deployment is
  // s * (sales + award) - (1 - s) * replacement - consumed.
  const consumed = ammo[1]
  const breakEven = kit.map(({ t, fromEmpty }) => ({
    tier: t, replacement: fromEmpty, consumed,
    requiredExtraction: Object.fromEntries(points.map(n => {
      const { meanGoods, meanAward } = overall[n]
      return [n, round((fromEmpty + consumed) / (fromEmpty + meanGoods + meanAward))]
    })),
    // This assumes everyone reaches the decision point. On success the
    // protected goods are already included in sales. Only a loss gets
    // a separate credit for them. Clamp to zero for self-funding kits.
    afterProtection: Object.fromEntries(points.map(n => {
      const { meanGoods, meanProtected, meanAwardAfterProtection } = overall[n]
      const uncovered = fromEmpty - meanProtected
      return [n, round(Math.max(0, uncovered + consumed) / (uncovered + meanGoods + meanAwardAfterProtection))]
    })),
  }))
  return {
    samples, seed, safes, cuts, overall, breakEven,
    five:entries.map(e=>({name:e.name,...summarize(e.results[5], kit)})),
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(routes(Number(process.argv.slice(2).find(s => s !== '--safes') || 1000),
    61214, process.argv.includes('--safes')), null, 2))
