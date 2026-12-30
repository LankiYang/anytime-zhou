import { worth } from '../cargo.js'
import { kitValue } from '../kitCatalog.js'
import { loadPreparedAmmo } from '../simulation/ammo.js'
import { deploy, checkpoint, settle } from '../rules.js'
import { confirmReturn } from '../outpost.js'
import { settleExchange } from '../exchange.js'
import { currentMap } from '../content/maps/index.js'

// Use the same catalogue values as the in-raid estimate. Count the
// equipment currently worn, attached parts and all carried copies once.
// On a loss only the safe returns. This estimate never moves any credits.
function returningValue(p, win) {
  return worth(p.secured, p.layout.secured) +
    (win ? kitValue(p.gear) + worth(p.bag, p.layout.bag) : 0)
}

// The profile and its at-risk snapshot are persisted as one record. A
// checkpoint/finish from a previous run must never settle the next run.
export function beginRun(profile, p, roomId = 'offline', map = currentMap) {
  if (profile.pending) throw Error('已有未结算的行动')
  if (p.runId) throw Error('请为每局创建独立角色实例')
  const runId = roomId + '/' + (profile.runs + 1)
  // Before the starting magazine consumes a box and before a possible
  // relief loan. Keep it on the server-side actor, out of the save format.
  p.startValue = returningValue(p, true)
  deploy(profile, p)
  // Capture the complete repeatable packing list before opening any boxes.
  loadPreparedAmmo(p)
  p.runId = runId
  Object.assign(profile.pending, { runId, mapId: map.id, mapVersion: map.version })
  return runId
}
function ownsRun(profile, p) {
  return !!p.runId && profile.pending?.runId === p.runId
}
export function saveRun(profile, p) {
  if (!ownsRun(profile, p)) return false
  const { runId, mapId, mapVersion } = profile.pending
  checkpoint(profile, p)
  Object.assign(profile.pending, { runId, mapId, mapVersion })
  return true
}
export function finishRun(profile, p, win) {
  if (!ownsRun(profile, p)) return null
  // Stage economy and mission changes together. Retain the outer profile
  // object which the lobby and inventory controllers keep by reference.
  const next = structuredClone(profile)
  const returned = returningValue(p, win)
  const result = confirmReturn(next, p, settle(next, p, win))
  // A found item left behind was never part of the initial loadout.
  // Unrelated market transactions and grants stay out of this comparison.
  result.spent = p.startValue - (returned - result.value)
  result.netValue = returned - p.startValue + (next.credits - profile.credits)
  result.exchange = settleExchange(next)
  result.runId = p.runId
  delete profile.pending
  Object.assign(profile, next)
  return result
}
