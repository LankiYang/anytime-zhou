export const MENU_FRAME_MS = 83

// Do not fill the WebGL command buffer with old camera poses while a slow
// GPU is still working. Never wait on a fence or skip a simulation tick.
// Two outstanding frames keep CPU and GPU work overlapped on fast devices.
export function framePacer(gl, canvas) {
  const pending = []
  let lastStart, yieldUntil = 0
  function reset() {
    // Context loss invalidates all WebGLSyncs, including those yet to signal.
    pending.length = 0
    lastStart = undefined
    yieldUntil = 0
  }
  canvas.addEventListener('webglcontextlost', reset)
  function available(menuTime) {
    // In menus, drain the previous work before submitting another
    // background. A driver taking >2 menu intervals per frame can
    // otherwise starve even a DOM button. Give input one short idle window
    // per slow submission. Returning to play cancels it immediately.
    const menu = menuTime !== undefined
    if (!menu) yieldUntil = 0
    while (pending.length >= (menu ? 1 : 2)) {
      const status = gl.clientWaitSync(pending[0], 0, 0)
      if (status === gl.TIMEOUT_EXPIRED) return false
      gl.deleteSync(pending.shift())
    }
    if (menu) {
      if (lastStart !== undefined) {
        const elapsed = menuTime - lastStart
        if (elapsed > 2 * MENU_FRAME_MS) yieldUntil = menuTime + Math.min(250, elapsed / 2)
      }
      lastStart = undefined
      if (menuTime < yieldUntil) return false
    }
    return true
  }
  function submitted(start) {
    lastStart = start
    if (!gl.fenceSync || pending.length >= 2) return
    const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)
    if (fence) pending.push(fence)
  }
  return { available, submitted }
}

// Sample the time BETWEEN submitted gameplay frames. A slow frame matters
// even above 500 ms. Break the interval explicitly on pause, tab change and
// reconnect instead of discarding the worst active stalls. No telemetry.
export function frameMeter() {
  const times = new Float64Array(180)
  const waits = new Uint32Array(times.length)
  let previous, count = 0, index = 0, pending = 0
  function pause() {
    previous = undefined
    pending = 0
  }
  function reset() {
    pause()
    count = index = 0
  }
  function frame(now, submitted) {
    if (!submitted) {
      if (previous !== undefined) pending++
      return
    }
    if (previous !== undefined && now > previous) {
      times[index] = now - previous
      waits[index] = pending
      index = (index + 1) % times.length
      count = Math.min(count + 1, times.length)
    }
    pending = 0
    previous = now
  }
  function fps() {
    if (count < 2) return null
    const n = Math.min(16, count)
    let elapsed = 0
    for (let i = 1; i <= n; i++) elapsed += times[(index + times.length - i) % times.length]
    return 1000 * n / elapsed
  }
  // The menu requests this snapshot once on opening, never in the hot loop.
  function report() {
    if (!count) return null
    const sorted = times.slice(0, count).sort()
    let queued = 0
    for (let i = 0; i < count; i++) queued += waits[i]
    return { count, p95: Math.ceil(sorted[Math.ceil(count * .95) - 1]),
      longest: Math.ceil(sorted[count - 1]), queued }
  }
  return { frame, fps, report, pause, reset }
}
