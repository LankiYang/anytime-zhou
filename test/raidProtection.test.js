import test from 'node:test'
import assert from 'node:assert/strict'
import { armorBonus, protection, lifeOf } from '../src/kitCatalog.js'
import { applyImpact } from '../src/simulation/protection.js'
import { beginRun, finishRun } from '../src/application/expedition.js'
import { newPlayer } from '../src/simulation/player.js'
import { loadProfile } from '../src/application/profile.js'
import { firstGrade } from '../src/simulation/ammo.js'
import { trialTargets, trialScore } from '../src/trialRange.js'

test('所有头盔和护甲的分区损耗与装备剩余防护逐点一致，四肢不扣甲', () => {
  for (const slot of ['helmet','vest'])
    for (const tier of protection[slot].keys())
      for (let life=0; life<=100; life++) {
        const gear = { helmet:4, vest:3, [slot]:tier }
        const condition = { [slot]:life }
        const p = { hp:100, armor:armorBonus(gear, condition), gear, condition }
        const untouched = slot === 'vest' ? 'helmet' : 'vest'
        const hit = { points:8, armorPoints:8, ammoLevel:2 }
        const limb = applyImpact(p,{...hit,zone:'limb'})
        assert.equal(limb.healthLoss,8)
        assert.equal(limb.armorLoss,0)
        assert.equal(lifeOf(p,slot), life)
        const start = p.armor
        const result = applyImpact(p,{...hit,zone:slot==='vest'?'body':'head'})
        assert.equal(p.armor, start-result.armorLoss)
        assert.equal(p.armor, armorBonus(gear,condition))
        assert.ok(lifeOf(p,slot) <= life)
        assert.equal(lifeOf(p,untouched),100)
        assert.equal(result.broken, result.armorLoss > 0 && !lifeOf(p,slot))
      }
})

test('临时防护先吸收躯干伤害，不给头部挡伤，也不把已破损防具修好', () => {
  const gear = { helmet:2,vest:4 }
  const condition = { vest:50,helmet:0 }
  const p = { hp:100, armor:armorBonus(gear,condition)+35, gear, condition }
  const hit = { points:20,armorPoints:26,ammoLevel:1 }
  const head = applyImpact(p,{...hit,zone:'head'})
  assert.equal(head.healthLoss,20)
  assert.equal(head.armorLoss,0)
  assert.equal(applyImpact(p,hit).armorLoss,19)
  assert.equal(p.condition.vest,50)
  applyImpact(p,hit)
  assert.ok(p.condition.vest < 50)
  assert.equal(p.armor, armorBonus(gear,condition))
  assert.equal(applyImpact(p,{...hit,armorPoints:99}).broken,true)
  assert.equal(p.condition.vest,0)
  assert.equal(applyImpact(p,hit).broken,false)
})

test('靶场复位一起恢复护具耐久，标注数值与真实防护一致', () => {
  const targets = trialTargets()
  const score = trialScore(targets)
  for (const t of targets) {
    assert.equal(t.armor,armorBonus(t.gear,t.condition))
    applyImpact(t,{points:36, armorPoints:26})
  }
  score.reset()
  for (const t of targets) assert.equal(t.maxArmor,armorBonus(t.gear,t.condition))
})

test('仅部署时拆包首匣，锁定、安全箱和不适配的弹药保留，上一局清单与总弹数守恒', () => {
  const q = loadProfile().profile
  const prepared = ['ammo', 'ammo556_2','ammo556_3','ammo762n_3']
  q.prepared = prepared.slice()
  q.layout.prepared = [{},{},{locked:true},{}]
  q.secured = ['ammo556_3']
  q.layout.secured = [{}]
  const p = newPlayer(q)
  const total = p.reserve + p.ammo
  assert.equal(p.ammoLevel,1)
  assert.equal(firstGrade(q.gear,q.prepared,q.layout.prepared),2)
  beginRun(q,p)
  assert.equal(p.ammoLevel,2)
  assert.equal(p.reserve + p.ammo,total)
  assert.deepEqual(q.lastPlan, prepared)
  assert.deepEqual(p.bag,['ammo','ammo556_3','ammo762n_3'])
  assert.deepEqual(p.secured,['ammo556_3'])
  const result = finishRun(q,p,true)
  assert.deepEqual(result.found,[])
  assert.equal(result.spent, 1800)
  assert.equal(result.netValue, -1800)
  assert.ok(!result.recovered.includes('ammo556_2'))
  assert.equal(result.recovered.filter(x=>x==='ammo556_3').length,2)
})
