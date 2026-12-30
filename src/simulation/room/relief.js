import { parts } from '../../kitCatalog.js'
import { buyQuote } from '../../exchange.js'
import { loadWeapons } from '../weaponSlots.js'
import { initAmmo, refreshAmmo } from '../ammo.js'

const gun = id => parts[id]?.k === 'weapon' || parts[id]?.k === 'sidearm'
const firearms = Object.keys(parts).filter(gun).sort((a, b) => parts[a].value - parts[b].value)

export function needsRelief(profile, gear, bag, secured) {
  const { weapon, secondary, sidearm } = gear
  const { credits } = profile
  if (weapon || secondary || sidearm || !Number.isSafeInteger(credits) || credits < 0) return false
  if (profile.stash.some(gun) || bag.some(gun) || secured.some(gun)) return false
  // Compare the current supplier's actual remaining stock, including
  // purchases this period. A player listing can vanish before deployment.
  for (const id of firearms) {
    // The catalogue value is only a lower bound on the retail price.
    if (parts[id].value > credits) break
    const offer = buyQuote(profile, id)
    if (offer && offer.cost <= credits) return false
  }
  return true
}

// Issue after embark. The loan never gets an inventory UID or a stash entry.
export function issueRelief(profile, p) {
  if (!needsRelief(profile, p.gear, p.bag, p.secured)) return
  p.relief = true
  p.gear.sidearm = 1
  Object.assign(p, loadWeapons(p.gear))
  initAmmo(p, 0)
  p.rounds[p.magAmmo.sidearm] = p.magSize * 2
  refreshAmmo(p)
}

export function reclaimRelief(p) {
  if (!p.relief) return
  p.gear.sidearm = 0
  delete p.relief
}

// A player who picked up a long gun no longer needs the extra reaction time.
export const reliefDelay = (p) => (p.relief && !p.gear.weapon && !p.gear.secondary ? 0.65 : 0)
