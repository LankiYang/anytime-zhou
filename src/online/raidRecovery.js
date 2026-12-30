// A new snapshot can contain both an open receipt and a hit. Damage wins:
// never open a panel again after dismissing it for that same server tick.
export function interruptLoot(previous, next, page, pending) {
  return !!(
    previous &&
    next &&
    !next.fallLoss &&
    next.hurtTick > previous.hurtTick &&
    (page === 'bag' || page === 'decode' || (page === 'play' && pending))
  )
}

// Keep the live seat while the browser recreates the GPU context. No timed
// reload here: it could throw away a local match or loop on a broken driver.
export function watchGraphics(canvas, { suspend, restore }) {
  let lost = false
  canvas.addEventListener('webglcontextlost', (event) => {
    event.preventDefault()
    if (lost || canvas.dataset.retiring) return
    lost = true
    suspend()
  })
  canvas.addEventListener('webglcontextrestored', () => {
    if (!lost) return
    lost = false
    restore()
  })
  return () => lost
}

// A long draw can leave a backlog of WebSocket tasks even before the
// connection reaches its normal silence deadline. Yield once per stale
// snapshot, without extending the deadline on a responsive client.
const stalledFrame = 500
const recoveryMs = 250
export function roomWatchdog(timeoutMs = 4800) {
  let previous = -Infinity, suspect = -Infinity, since = 0
  return (now, received) => {
    const stalled = now - previous > stalledFrame
    previous = now
    const age = now - received
    if (stalled && age > stalledFrame && suspect !== received) {
      suspect = received
      since = now
      return 'wait'
    }
    if (suspect === received && now - since < recoveryMs) return 'wait'
    return age > timeoutMs ? 'retry' : 'live'
  }
}

// Another animation callback can run hundreds of ms later, still *before*
// queued network tasks. Give them real turns without submitting another
// frame. Resume early on a fresh snapshot; a silent socket gets a bounded
// number of chances even if the browser clock is being throttled.
export function yieldRoomTasks(ready, resume, schedule = setTimeout) {
  const turns = 8
  const delay = Math.ceil(recoveryMs / turns)
  let remaining = turns
  function check() {
    if (ready() || --remaining === 0) resume()
    else schedule(check, delay)
  }
  schedule(check, delay)
}
