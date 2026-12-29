// Indexed by protection tier, then by ammunition level minus one.
// All changes here participate in the room's content compatibility stamp.
export const armorRules = Object.freeze({
  mitigation: Object.freeze([
    [0, 0, 0],
    [0.58, 0.16, 0.04],
    [0.63, 0.35, 0.09],
    [0.74, 0.55, 0.14],
    [0.81, 0.66, 0.29],
    [0.89, 0.75, 0.43],
    [0.9, 0.82, 0.54],
  ].map(Object.freeze)),
  wear: Object.freeze([0.72, 1.02, 1.16]),
  helmetWear: 0.5,
  helmetFraction: 0.44,
  helmetLimit: 0.34,
  head: 1.8,
  limb: 0.52,
})
