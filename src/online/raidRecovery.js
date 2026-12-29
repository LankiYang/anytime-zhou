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

// A suspended tab or a long shader compilation can put RAF ahead of a
// backlog of WebSocket events. Allow one event-loop turn for those events
// without extending the timeout for a genuinely silent, responsive client.
export function roomWatchdog(timeoutMs = 4800) {
  let previous = -Infinity, suspect = -Infinity, since = 0
  return (now, received) => {
    const stalled = now - previous > 500
    previous = now
    if (now - received <= timeoutMs) {
      suspect = -Infinity
      return 'live'
    }
    if (suspect === received) return now - since >= 250 ? 'retry' : 'wait'
    if (!stalled) return 'retry'
    suspect = received
    since = now
    return 'wait'
  }
}
