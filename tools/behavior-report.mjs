// Offline, read-only. Example: node tools/behavior-report.mjs /path/behavior.sqlite 2026-12-21
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

// Use only events that were already present. An elapsed clock belongs to a
// single page. A reconnect can contribute an action but cannot reset the
// time to first search or manufacture a second game.
function distribution(values) {
  values.sort((a, b) => a - b)
  const percentile = p => values[Math.ceil(p * values.length) - 1] ?? null
  return { samples: values.length, p50: percentile(.5), p90: percentile(.9) }
}

function since(entry, step) {
  return step?.page === entry.page && step.seq > entry.seq && step.elapsed >= entry.elapsed
    ? step.elapsed - entry.elapsed : null
}

function raidLoop(rounds) {
  const searches = [], shots = [], first = new Map()
  const repeat = new Set(), quick = new Set()
  const earlyAbandon = { withinMs: 30000, timedAbandons: 0, searchedNoFire: 0 }
  const report = { entries: 0, searched: 0, fired: 0, both: 0, finished: 0, extracted: 0, bothAndExtracted: 0,
    abandoned: 0, firstResults: { extracted: { players: 0, returned: 0 }, unsuccessful: { players: 0, returned: 0 } } }
  for (const r of rounds) {
    if (!r.entry) continue
    report.entries++
    if (r.searched) report.searched++
    if (r.fired) report.fired++
    if (r.searched && r.fired) report.both++
    if (r.finish) report.finished++
    if (r.finish?.reason === 'extracted') {
      report.extracted++
      if (r.searched && r.fired) report.bothAndExtracted++
    }
    const search = since(r.entry, r.searched), fire = since(r.entry, r.fired)
    if (search !== null) searches.push(search)
    if (fire !== null) shots.push(fire)
    if (r.finish?.reason === 'abandoned') {
      report.abandoned++
      const duration = since(r.entry, r.finish)
      if (duration !== null) {
        earlyAbandon.timedAbandons++
        // A pacing indicator only. The existing events cannot tell what was
        // collected or protected, or why a player chose to leave.
        if (duration <= earlyAbandon.withinMs && !r.fired && search !== null &&
            search <= duration && r.searched.seq < r.finish.seq) {
          earlyAbandon.searchedNoFire++
          if (quick.has(r.entry.player)) repeat.add(r.entry.player)
          quick.add(r.entry.player)
        }
      }
    }
    const player = first.get(r.entry.player)
    if (!player) first.set(r.entry.player, { earliest: r, latest: r })
    else {
      if (r.entry.at < player.earliest.entry.at) player.earliest = r
      if (r.entry.at > player.latest.entry.at) player.latest = r
    }
  }
  for (const { earliest, latest } of first.values()) {
    const reason = earliest.finish?.reason
    if (!['extracted', 'abandoned', 'eliminated', 'disconnected', 'timeout', 'loss'].includes(reason)) continue
    const group = reason === 'extracted' ? report.firstResults.extracted : report.firstResults.unsuccessful
    group.players++
    if (earliest !== latest && latest.entry.at > earliest.finish.at) group.returned++
  }
  return { ...report, firstSearchMs: distribution(searches), firstFireMs: distribution(shots),
    earlyAbandon: { ...earlyAbandon, players: quick.size, repeatPlayers: repeat.size } }
}

export function summarize(db, date, device='all') {
  const start = Date.parse(date+'T00:00:00+08:00')
  if (!Number.isFinite(start) || new Date(start+28800000).toISOString().slice(0,10)!==date ||
      !['mobile','desktop','all'].includes(device)) throw Error('日期或设备无效')
  const rows = db.prepare(`SELECT * FROM events WHERE at >= ? AND at < ? AND (?='all' OR device=?)
    ORDER BY at,page,seq`).iterate(start,start+86400000,device,device)
  const pages = new Map(), users = new Map(), failures = {}, stages = {}
  const modes = {raid:new Map(),duel:new Map()}
  const raids = new Map()
  for (const e of rows) {
    if (!pages.has(e.page)) pages.set(e.page,new Set())
    pages.get(e.page).add(e.stage)
    if (e.stage.endsWith('Error')) {
      const k=e.stage+'.'+e.reason
      failures[k]=(failures[k]||0)+1
    }
    if (!e.player) continue
    if (!users.has(e.player)) users.set(e.player,new Set())
    if (!users.get(e.player).has(e.stage)) {
      stages[e.stage]=(stages[e.stage]||0)+1
      users.get(e.player).add(e.stage)
    }
    if (!e.game || !e.mode) continue
    const games=modes[e.mode], key=e.player+':'+e.game
    if (!games.has(key)) games.set(key,new Set())
    games.get(key).add(e.stage)
    if (e.mode === 'raid' && ['entered','searched','fired','finished'].includes(e.stage)) {
      if (!raids.has(key)) raids.set(key,{})
      const raid = raids.get(key)
      const step = e.stage === 'entered' ? 'entry' : e.stage === 'finished' ? 'finish' : e.stage
      raid[step] ??= e
    }
  }
  const opens=[...pages.values()].filter(s=>s.has('open'))
  const count=(...steps)=>opens.filter(s=>steps.every(k=>s.has(k))).length
  const modesReport={}, rounds=new Map()
  const newcomers=[...users].filter(([,s])=>s.has('newProfile'))
  const newProfileStages={}
  for (const [,steps] of newcomers)
    for (const stage of steps) newProfileStages[stage]=(newProfileStages[stage]||0)+1
  for (const [mode,games] of Object.entries(modes)) {
    const data={players:0,entries:0,finished:0,loadingWithoutEntry:0,repeatPlayers:0}
    const people=new Map()
    for (const [key,set] of games) {
      if (!set.has('entered')) {
        if (set.has('loading')) data.loadingWithoutEntry++
        continue
      }
      const player=key.split(':')[0]
      people.set(player,(people.get(player)||0)+1)
      rounds.set(player,(rounds.get(player)||0)+1)
      data.entries++
      if (set.has('finished')) data.finished++
    }
    data.players=people.size
    data.repeatPlayers=[...people.values()].filter(n=>n>1).length
    modesReport[mode]=data
  }
  return {date,device,opens:opens.length,loginPages:count('login'),lobbyPages:count('login','lobby'),
    uniquePlayersByStage:stages,newProfileStages,failedAttempts:failures,modes:modesReport,
    raidLoop: {
      all: raidLoop(raids.values()),
      newProfiles: raidLoop([...raids.values()].filter(r => users.get(r.entry?.player)?.has('newProfile'))),
    },
    newProfilesWithSecondMatch:newcomers.filter(([id])=>rounds.get(id)>=2).length,
    secondMatchPlayers:[...rounds.values()].filter(n=>n>=2).length}
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [, ,file, date,device]=process.argv
  const db=new DatabaseSync(file,{readOnly:true})
  try { console.log(JSON.stringify(summarize(db,date,device),null,2)) } finally { db.close() }
}
