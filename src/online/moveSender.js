// Send edges immediately and sample continuous steering at the established
// 20 Hz. A fully neutral input expires to the same neutral state. Keep an
// occasional refresh, and never defer a new turn until that refresh.
export function moveSender(send) {
  let last, next = 0, idleRefresh = 0
  function transmit(input, player, now, force = false) {
    const dx = input.dx, dz = input.dz, crouch = !!input.crouch, run = !!input.run
    const aim = !!input.canAim, hold = !!input.hold, lean = input.lean || 0
    const { yaw, pitch } = player
    const neutral = !dx && !dz && !run && !crouch && !aim && !hold && !lean
    if (!force && last && Math.sign(last.dx) === Math.sign(dx) && Math.sign(last.dz) === Math.sign(dz) &&
        last.run === run && last.crouch === crouch && last.aim === aim && last.hold === hold && last.lean === lean) {
      if (now + 1e-8 < next) return
      if (neutral && last.yaw === yaw && last.pitch === pitch && now < idleRefresh) return
    }
    const fields = { dx, dz, crouch, run, yaw, pitch, aim, hold, lean }
    if (send('move', fields)) {
      last = fields
      next = now + 0.05
      idleRefresh = now + 0.75
    }
  }
  return { transmit, reset() { last = null } }
}
