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

export const searchRules = Object.freeze({
  nearby: 5,
  // A separate seed picks one already-stocked case near each entrance.
  // Cumulative chances for the three 5.56 supply grades, then a spare plate.
  gradeThree: 0.035,
  gradeTwo: 0.58,
  gradeOne: 0.88,
  first: Object.freeze([0.16, 0.044, 0.022]),
  later: Object.freeze([0.27, 0.05, 0.037]),
})

// Cumulative milestones, never additive. The displayed award is paid only
// on extraction, based on the unprotected new cargo still being carried.
export const evacuation = Object.freeze({
  steps: Object.freeze([
    { value: 10000, sites: 1, award: 900 },
    { value: 35000, sites: 2, award: 2200 },
    { value: 70000, sites: 3, award: 4000 },
    { value: 120000, sites: 4, award: 6500 },
  ].map(Object.freeze)),
  guard: 400,
  player: 900,
  bountyCap: 2000,
})
