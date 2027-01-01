import { armorRules as rules } from '../content/raidBalance.js'
import { lifeOf, protection } from '../kitCatalog.js'

// Damage and durability are independent. A single remaining point covers
// only that fraction of a hit. Ammunition never changes unarmored damage.
export function losses(hp, remaining, points, armorPoints = Math.ceil(points * 0.71), ammoLevel = 1, tier = 1, zone = 'body') {
  if (zone === 'limb' || !remaining || !tier || !armorPoints)
    return { healthLoss: Math.min(hp, points), armorLoss: 0 }
  const grade = ammoLevel - 1
  const head = zone === 'head'
  const cost = Math.max(1, Math.round(armorPoints * rules.wear[grade] * (head ? rules.helmetWear : 1)))
  const armorLoss = Math.min(remaining, cost)
  const base = rules.mitigation[tier][grade]
  const fraction = head ? Math.min(rules.helmetLimit, rules.helmetFraction * base) : base
  const blocked = Math.round(points * fraction * armorLoss / cost)
  return { healthLoss: Math.min(hp, points - blocked), armorLoss }
}

// Keep physical copies as the sole source of persistent protection. Spare
// plates and outpost lining count towards the torso only and are spent first.
// Moving a worn copy between the ground and a player never repairs it.
export function applyImpact(p, { zone = 'body', points, armorPoints, ammoLevel }) {
  const vest = p.gear?.vest ?? 0
  const helmet = p.gear?.helmet ?? 0
  const head = zone === 'head'
  const slot = head ? 'helmet' : 'vest'
  const hat = Math.ceil(protection.helmet[helmet] * lifeOf(p, 'helmet') / 100)
  const jacket = Math.ceil(protection.vest[vest] * lifeOf(p, 'vest') / 100)
  const physical = head ? hat : jacket
  const extra = head ? 0 : Math.max(0, p.armor - jacket - hat)
  const available = Math.min(p.armor, physical + extra)
  const tier = physical ? (head ? helmet : vest) : extra ? 1 : 0
  const result = losses(p.hp, available, points, armorPoints, ammoLevel, tier, zone)
  const { healthLoss, armorLoss } = result
  p.hp -= healthLoss
  p.armor -= armorLoss
  if (armorLoss > extra) {
    // armorBonus rounds up. Rounding down here is its exact inverse for
    // every catalog entry (all have at most 100 points).
    const left = physical - (armorLoss - extra)
    p.armorWear ??= {}
    p.armorWear[slot] = (p.armorWear[slot] ?? 0) + armorLoss - extra
    p.condition ??= {}
    p.condition[slot] = Math.floor(left * 100 / protection[slot][tier])
  }
  return { zone, healthLoss, armorLoss, broken: armorLoss > 0 && armorLoss === available }
}
