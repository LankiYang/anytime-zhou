import test from 'node:test'
import assert from 'node:assert/strict'
import { routes } from '../tools/balance/routes.mjs'
import {
  grades,
  gunInfo,
  matrix,
  patterns,
  simulate,
  survey,
  tiers,
  weapons,
  zones,
} from '../tools/balance/combat.mjs'
import { duels, economy, pricing, supply } from '../tools/balance/audit.mjs'
import { armorBonus } from '../src/kitCatalog.js'
import { losses } from '../src/simulation/protection.js'
import { gameImpact } from '../src/simulation/fieldEffects.js'
import { resolveContact } from '../src/simulation/room/contest.js'
import { characterOf } from '../src/content/characters.js'

const starter = { weapon: 1 }

test('最低寄售净额不低于回收价，参考价不高于供应商，维修不贵于回收后重购', () => {
  const { totals, repair } = pricing()
  assert.ok(totals.tradable >= 229 && totals.withSupplier > 0)
  assert.equal(totals.belowRecycle, 0)
  assert.equal(totals.aboveSupplier, 0)
  assert.equal(repair.comparisons, 600)
  assert.equal(repair.moreAtZero, 0)
  assert.equal(repair.moreAtHalf, 0)
})

test('离线评估所用的现行伤害与房间逐发结算一致，含混合部位与残甲', () => {
  for (const { gear } of weapons)
    for (const grade of grades)
      for (const [vest, helmet, life, distance] of [
        [0, 0, 100, 10],
        [4, 4, 100, 10],
        [6, 0, 50, 80],
        [0, 3, 100, 30],
        [2, 5, 1, 10],
      ]) {
        const from = { gear, slot: gear.weapon ? 0 : 2, hits: 0, kills: 0, x: 0, z: 0 }
        const condition = { vest: life, helmet: life }
        const to = {
          hp: characterOf({}).maxHp,
          gear: { vest, helmet },
          condition,
          armor: armorBonus({ vest, helmet }, condition),
          x: 0,
          z: distance,
          yaw: 0,
        }
        const { stats } = gunInfo(gear)
        const s = simulate({ gear, vest, helmet, life, distance, grade, pattern: 'mixed', trace: true })
        for (const [i, shot] of s.history.entries()) {
          const zone = patterns.mixed[i % patterns.mixed.length]
          resolveContact(
            {
              from,
              to,
              zone,
              precise: zone === 'head',
              ...gameImpact(stats, distance, zone),
              ammoLevel: grade,
            },
            i + 1,
          )
          assert.equal(to.hp, shot.hp)
          assert.equal(to.armor, shot.total)
          if (i + 1 < s.count) assert.ok(to.hp > 0)
        }
        assert.equal(to.hp, 0)
      }
})

test('规则只消耗对应部位的防具，最后一点耐久不会抵掉整发伤害', () => {
  for (const zone of zones)
    for (const grade of grades) {
      const {
        history: [hit],
      } = simulate({ gear: starter, grade, pattern: zone, trace: true, helmet: 3, vest: 4 })
      const head = armorBonus({ helmet: 3 }),
        body = armorBonus({ vest: 4 })
      assert.equal(hit.head, head - (zone === 'head' ? hit.armorLoss : 0))
      assert.equal(hit.body, body - (zone === 'body' ? hit.armorLoss : 0))
      if (zone === 'limb') assert.equal(hit.armorLoss, 0)
      for (const tier of tiers.slice(1)) {
        const impact = gameImpact(gunInfo(starter).stats, 10, zone)
        const result = losses(100, 1, impact.points, impact.armorPoints, grade, tier, zone)
        assert.ok(result.healthLoss >= impact.points - 2)
        assert.equal(result.armorLoss, zone === 'limb' ? 0 : 1)
      }
    }
})

test('全枪库每一段射程、满甲和残甲，升级弹不增加所需发数，升甲不降低所需发数', () => {
  assert.equal(weapons.length, 77)
  for (const { gear, name } of weapons) {
    const { stats } = gunInfo(gear)
    for (const { to: distance } of stats.falloff)
      for (const life of [1, 50, 100]) {
        const data = {}
        for (const pattern of Object.keys(patterns)) {
          const rows = matrix({ gear, distance, pattern, life })
          data[pattern] = rows
          for (let g = 0; g < 3; g++)
            for (const t of tiers) {
              const result = rows[g][t]
              const context = [name, distance, life, pattern, g, t].join(' ')
              if (t) assert.ok(result.count >= rows[g][t - 1].count, context)
              if (g) assert.ok(result.count <= rows[g - 1][t].count, context)
              if (!t || pattern === 'limb') assert.equal(result.count, rows[0][0].count, context)
              if (result.count > stats.capacity) assert.equal(result.time, null)
              if (pattern === 'head' || pattern === 'opening')
                assert.ok(result.count <= data.body[g][t].count, context)
            }
        }
      }
  }
})

test('弹甲表保留无甲伤害与低档反制，4 级甲示例能区别三档弹', () => {
  const m = matrix({ gear: starter })
  assert.deepEqual(
    m.map((r) => r[0].count),
    [3, 3, 3],
  )
  assert.deepEqual(
    m.map((r) => r[4].count),
    [6, 5, 4],
  )
  assert.deepEqual(
    m.map((r) => r[4].time),
    [370, 296, 222],
  )
  assert.ok(m[0][6].count <= 7)
  const trial = survey(weapons)
  assert.ok(trial.same13 < 0.12 * trial.cases)
  assert.ok(trial.same23 < 0.45 * trial.cases)
  for (const { gear } of weapons)
    for (const vest of [1, 2, 3])
      for (const grade of grades) {
        const n = (pattern) => simulate({ gear, vest, grade, pattern }).count
        assert.ok(n('limb') >= n('body'))
      }
})

test('评估读取游戏中的实际补给、竞技场预设与地图，种子可复算', () => {
  const e = economy()
  assert.equal(e.before.grade, 1)
  assert.equal(e.after.grade, 3)
  assert.equal(e.before.reserve + e.before.mag, e.after.reserve + e.after.mag)
  assert.ok(e.kit[1].pair < e.cash && e.kit[2].pair > e.cash)
  const d = duels()
  assert.equal(d.length, 10)
  assert.ok(d.every((p) => p.grade === Math.max(1, Math.ceil(p.vest/2))))
  const a = supply(4)
  assert.deepEqual(supply(4), a)
  assert.ok(a.places.every((p) => p.ids.length === 5 && p.upgrade <= p.fit && p.fit <= p.ammo))
  assert.ok(a.guards.vsStarter[0] >= a.guards.vsStarter[2])
})

test('保险箱路线不预知掉落，前三箱相同，回本率按实际货值、带出奖和重购成本计算', () => {
  assert.throws(() => routes(0))
  const plain = routes(5, 61214)
  const mixed = routes(5, 61214, true)
  const { kit, ammo } = economy()
  for (const count of [1,3]) assert.deepEqual(plain.overall[count], mixed.overall[count])
  for (const run of [plain, mixed]) {
    const { n, meanGoods, meanAward, reached } = run.overall[5]
    assert.equal(n, 5 * run.five.length)
    assert.ok(reached.every((r, i) => r >= 0 && r <= (i ? reached[i-1] : 1)))
    for (const {meanGoods, meanProtected, coversReplacement} of Object.values(run.overall)) {
      assert.ok(meanProtected > 0 && meanProtected <= meanGoods)
      assert.equal(coversReplacement.length, kit.length)
      assert.ok(coversReplacement.every((r, i) => r >= 0 && r <= (i ? coversReplacement[i-1] : 1)))
    }
    assert.equal(run.breakEven.length, kit.length)
    for (const { tier, replacement, consumed, requiredExtraction } of run.breakEven) {
      assert.equal(replacement, kit[tier].fromEmpty)
      assert.equal(consumed, ammo[1])
      const s = requiredExtraction[5]
      const net = s * (meanGoods + meanAward) - (1-s) * replacement - consumed
      assert.ok(Math.abs(net) <= (replacement + meanGoods + meanAward) * 0.000501)
    }
  }
  assert.ok(mixed.overall[5].meanGoods > plain.overall[5].meanGoods)
})

test('在同一批掉落上试放安全箱，失败保留，成功按未保护货值重算奖金且整包只计一次', () => {
  for (const safes of [false, true]) {
    const { overall, breakEven } = routes(5, 61214, safes)
    for (const [count, row] of Object.entries(overall)) {
      const { meanGoods, meanProtected, meanAward, meanAwardAfterProtection, reducedAward } = row
      assert.ok(reducedAward > 0 && reducedAward <= 1)
      assert.ok(meanAwardAfterProtection >= 0 && meanAwardAfterProtection < meanAward)
      for (const { replacement, consumed, afterProtection } of breakEven) {
        const p = afterProtection[count]
        const loss = meanProtected - replacement - consumed
        const win = meanGoods + meanAwardAfterProtection - consumed
        assert.ok(p >= 0 && p <= 1)
        if (loss >= 0) assert.equal(p, 0)
        else assert.ok(Math.abs(p * win + (1 - p) * loss) <= (win - loss) * 0.000501)
      }
    }
    assert.equal(breakEven[0].afterProtection[5], 0)
    assert.ok(breakEven[4].afterProtection[5] > 0)
  }
})
