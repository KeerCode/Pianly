/**
 * Ear Practice: what to play to the user, per difficulty, and whether what
 * they played back is right. Pure (no audio, no DOM) so tools/earTargetsTest.mjs
 * can check every difficulty over thousands of draws.
 *
 * MIDI numbers throughout; Pianly names middle C (MIDI 60) "C3".
 *
 * Realism rules every target follows:
 *  - A hand never spans more than an octave (12 semitones) and holds at most
 *    4 notes; the left hand stays below the right hand.
 *  - Chords are real chord shapes (triads, sus, sevenths) in close voicing,
 *    any inversion. When both hands play, they play the SAME chord: the left
 *    hand takes the bass (root, or the 3rd/5th for an inversion), the right
 *    hand the chord above it, as a pianist would voice it.
 *  - Notes stay in the comfortable middle of the keyboard, where pitches are
 *    easy to hear (no rumbling low bass or tinkly top octave).
 */

export const EAR_DIFFICULTIES = [
  { id: 1, name: 'Beginner', desc: 'Single white key near middle C' },
  { id: 2, name: 'Easy',     desc: 'Single note, any key' },
  { id: 3, name: 'Novice',   desc: 'Two notes, one hand' },
  { id: 4, name: 'Medium',   desc: 'Major or minor chord, one hand' },
  { id: 5, name: 'Advanced', desc: 'One note each hand' },
  { id: 6, name: 'Hard',     desc: 'Chord over a bass note' },
  { id: 7, name: 'Expert',   desc: 'Chords in both hands' },
]

// Keyboard regions (MIDI). Middle C = 60.
const LH = { min: 36, max: 57 }   // C1 .. A2 (Pianly names): bass register
const RH = { min: 60, max: 84 }   // C3 .. C5: melody / chord register
export const MAX_HAND_SPAN = 12   // an octave: what any hand can reach
const MAX_HAND_NOTES = 4

const WHITE = new Set([0, 2, 4, 5, 7, 9, 11])

// Interval sizes (semitones) for two-note targets: 2nds through the octave,
// no tritone or sevenths at this level (hard to hear, rare as a pair).
const INTERVALS = [2, 3, 4, 5, 7, 8, 9, 12]

const CHORDS = {
  major: [0, 4, 7],
  minor: [0, 3, 7],
  dim:   [0, 3, 6],
  aug:   [0, 4, 8],
  sus2:  [0, 2, 7],
  sus4:  [0, 5, 7],
  maj7:  [0, 4, 7, 11],
  min7:  [0, 3, 7, 10],
  dom7:  [0, 4, 7, 10],
}

export function randInt(min, max, rnd = Math.random) { return min + Math.floor(rnd() * (max - min + 1)) }
function pick(arr, rnd) { return arr[Math.floor(rnd() * arr.length)] }

/**
 * Close voicing of a chord in a given inversion, as offsets from its lowest
 * note: e.g. major, inversion 1 -> E G C -> [0, 3, 8].
 */
export function voicing(shape, inversion) {
  const tones = shape.slice(inversion).concat(shape.slice(0, inversion).map((t) => t + 12))
  return tones.map((t) => t - tones[0])
}

/** Put `offsets` on the keyboard with the lowest note in [lo, hi - span]; null if it doesn't fit. */
function place(offsets, lo, hi, rnd) {
  const span = offsets[offsets.length - 1]
  if (hi - span < lo) return null
  const base = randInt(lo, hi - span, rnd)
  return offsets.map((o) => base + o)
}

/** Lowest MIDI note >= lo with pitch class pc. */
function atOrAbove(pc, lo) { return lo + ((pc - lo) % 12 + 12) % 12 }

/**
 * @param {number} difficulty  1..7
 * @param {() => number} [rnd]  random source (tests pass a seeded one)
 * @returns {{ left: number[], right: number[], label: string }}  sorted MIDI notes per hand
 */
export function generateEarTarget(difficulty, rnd = Math.random) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const t = draw(difficulty, rnd)
    if (t && isRealistic(t)) return t
  }
  return { left: [], right: [60], label: 'Single note' } // never reached in practice (see the test)
}

function draw(difficulty, rnd) {
  switch (difficulty) {
    case 1: { // a white key, middle C up to the next C
      const whites = []
      for (let m = 60; m <= 72; m++) if (WHITE.has(m % 12)) whites.push(m)
      return { left: [], right: [pick(whites, rnd)], label: 'Single note' }
    }
    case 2: // any key, around the middle of the keyboard
      return { left: [], right: [randInt(53, 79, rnd)], label: 'Single note' }
    case 3: { // a two-note interval in one hand
      const n = place([0, pick(INTERVALS, rnd)], 55, 81, rnd)
      return n && { left: [], right: n, label: 'Two notes' }
    }
    case 4: { // a major or minor triad, any inversion, one hand
      const shape = pick([CHORDS.major, CHORDS.minor], rnd)
      const n = place(voicing(shape, randInt(0, 2, rnd)), 55, 81, rnd)
      return n && { left: [], right: n, label: 'Chord, one hand' }
    }
    case 5: { // bass note + melody note, 1 to 2.5 octaves apart
      const bass = randInt(43, 57, rnd)
      const lo = Math.max(RH.min, bass + 12)
      const hi = Math.min(79, bass + 31)
      if (hi < lo) return null
      return { left: [bass], right: [randInt(lo, hi, rnd)], label: 'One note each hand' }
    }
    case 6: { // a triad in the right hand over its bass note in the left
      const shape = pick([CHORDS.major, CHORDS.minor, CHORDS.minor, CHORDS.major, CHORDS.dim, CHORDS.sus4], rnd)
      return twoHandChord(shape, false, rnd, 'Chord over a bass note')
    }
    case 7: { // full chords in both hands, sevenths included
      const shape = pick(Object.values(CHORDS), rnd)
      return twoHandChord(shape, true, rnd, 'Chords in both hands')
    }
    default:
      return { left: [], right: [60], label: 'Single note' }
  }
}

/**
 * One chord shared between the hands. The bass is the root most of the time
 * (otherwise the 3rd or 5th: an inversion); the right hand plays the chord in
 * close voicing above it. With `fullLeft`, the left hand adds a fifth or an
 * octave above its bass (the common open left-hand shapes).
 */
function twoHandChord(shape, fullLeft, rnd, label) {
  const rootPc = randInt(0, 11, rnd)
  const bassTone = rnd() < 0.7 ? 0 : pick(shape.slice(1, 3), rnd) // root, or the 3rd/5th
  const bassPc = (rootPc + bassTone) % 12
  const lows = []
  for (let m = atOrAbove(bassPc, LH.min); m <= LH.max; m += 12) lows.push(m)
  if (!lows.length) return null
  const bass = pick(lows, rnd)

  let left = [bass]
  if (fullLeft) {
    const fifth = shape.includes(7) && bassTone === 0
    const r = rnd()
    if (fifth && r < 0.45) left = [bass, bass + 7]
    else if (r < 0.8) left = [bass, bass + 12]
  }

  // Right hand: the chord's own voicing (any inversion), starting above the left hand.
  const inv = randInt(0, shape.length - 1, rnd)
  const offsets = voicing(shape, inv)
  const startPc = (rootPc + shape[inv]) % 12 // the chord tone this voicing starts on
  const lowestRh = Math.max(RH.min, left[left.length - 1] + 3)
  const starts = []
  for (let m = atOrAbove(startPc, lowestRh); m + offsets[offsets.length - 1] <= RH.max; m += 12) starts.push(m)
  if (!starts.length) return null
  const start = pick(starts, rnd)
  const right = offsets.map((o) => start + o)
  // Keep the hands within a comfortable distance (a big gap sounds like two pieces).
  if (right[0] - left[left.length - 1] > 24) return null
  return { left, right, label }
}

/** Physical/musical sanity: what the test checks for every target. */
export function isRealistic({ left, right }) {
  for (const hand of [left, right]) {
    if (hand.length > MAX_HAND_NOTES) return false
    if (hand.length && hand[hand.length - 1] - hand[0] > MAX_HAND_SPAN) return false
    for (let i = 1; i < hand.length; i++) if (hand[i] <= hand[i - 1]) return false // sorted, no duplicates
  }
  if (!right.length) return false
  if (left.length && left[left.length - 1] >= right[0]) return false // hands don't cross
  const all = [...left, ...right]
  return all.every((m) => m >= 21 && m <= 108)
}

/** All notes of a target, low to high. */
export function targetNotes(t) { return [...t.left, ...t.right] }

/**
 * Did the player play exactly the target? With `anyOctave`, the same note
 * names in any octave count (and the same number of notes).
 * @param {Iterable<number>} played
 */
export function isMatch(played, target, anyOctave = false) {
  const p = [...new Set(played)]
  const t = targetNotes(target)
  if (p.length !== t.length) return false
  if (!anyOctave) return t.every((m) => p.includes(m))
  const pcs = (arr) => [...new Set(arr.map((m) => ((m % 12) + 12) % 12))].sort((a, b) => a - b).join()
  return pcs(p) === pcs(t)
}
