// Do not fill the WebGL command buffer with old camera poses while a slow
// GPU is still working. Never wait on a fence or skip a simulation tick.
// Two outstanding frames keep CPU and GPU work overlapped on fast devices.
export function framePacer(gl, canvas) {
  const pending = []
  function reset() {
    // Context loss invalidates all WebGLSyncs, including those yet to signal.
    pending.length = 0
  }
  canvas.addEventListener('webglcontextlost', reset)
  function available() {
    if (pending.length < 2) return true
    const status = gl.clientWaitSync(pending[0], 0, 0)
    if (status === gl.TIMEOUT_EXPIRED) return false
    gl.deleteSync(pending.shift())
    return true
  }
  function submitted() {
    if (!gl.fenceSync || pending.length >= 2) return
    const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)
    if (fence) pending.push(fence)
  }
  return { available, submitted }
}
