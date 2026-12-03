/**
 * Ear Practice targets: every difficulty, thousands of draws, each one checked
 * to be playable and musically sensible, plus the answer matching.
 *
 *   npm run test:ear
 */
import { EAR_DIFFICULTIES, generateEarTarget, isRealistic, isMatch, voicing, MAX_HAND_SPAN } from '../src/practice/earTargets.js'

let pass = 0, fail = 0
const check = (name, ok, extra = '') => { if (ok) pass++; else fail++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? '  — ' + extra : ''}`) }

function mulberry32(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const pc = (m) => ((m % 12) + 12) % 12
const pcSet = (arr) => [...new Set(arr.map(pc))].sort((a, b) => a - b)
const N = 5000

// Each hand's expected size per difficulty: [left sizes, right sizes]
const SIZES = {
  1: [[0], [1]], 2: [[0], [1]], 3: [[0], [2]], 4: [[0], [3]],
  5: [[1], [1]], 6: [[1], [3]], 7: [[1, 2], [3, 4]],
}
// Is a pitch-class set a major or minor triad (in any transposition)?
function isMajMinTriad(set) {
  if (set.length !== 3) return false
  for (let root = 0; root < 12; root++) {
    for (const sh of [[0, 4, 7], [0, 3, 7]]) {
      if (pcSet(sh.map((x) => x + root)).join() === set.join()) return true
    }
  }
  return false
}

console.log('Ear Practice targets')
for (const d of EAR_DIFFICULTIES) {
  const rnd = mulberry32(100 + d.id)
  const draws = Array.from({ length: N }, () => generateEarTarget(d.id, rnd))
  const [ls, rs] = SIZES[d.id]
  const bad = draws.filter((t) => !isRealistic(t))
  const wrongSize = draws.filter((t) => !ls.includes(t.left.length) || !rs.includes(t.right.length))
  const spans = draws.map((t) => Math.max(t.left.length ? t.left.at(-1) - t.left[0] : 0, t.right.at(-1) - t.right[0]))
  const distinct = new Set(draws.map((t) => [...t.left, ...t.right].join())).size
  console.log(`   ${String(d.id)} ${d.name.padEnd(9)} ${d.desc.padEnd(32)} distinct ${distinct}, widest hand ${Math.max(...spans)} semitones`)
  check(`${d.name}: all ${N} draws are playable (hand ≤ ${MAX_HAND_SPAN} semitones, ≤ 4 notes, hands don't cross)`, bad.length === 0, bad[0] ? JSON.stringify(bad[0]) : '')
  check(`${d.name}: right number of notes in each hand`, wrongSize.length === 0, wrongSize[0] ? JSON.stringify(wrongSize[0]) : '')
  check(`${d.name}: varied (${distinct} different targets)`, distinct >= (d.id === 1 ? 8 : 20))
  check(`${d.name}: stays in the middle of the keyboard`, draws.every((t) => t.left.concat(t.right).every((m) => m >= 36 && m <= 84)))

  if (d.id === 1) check('Beginner: white keys from middle C to the next C', draws.every((t) => [0, 2, 4, 5, 7, 9, 11].includes(pc(t.right[0])) && t.right[0] >= 60 && t.right[0] <= 72))
  if (d.id === 3) check('Novice: no tritones or sevenths', draws.every((t) => ![6, 10, 11].includes(t.right[1] - t.right[0])))
  if (d.id === 4) {
    check('Medium: always a major or minor triad', draws.every((t) => isMajMinTriad(pcSet(t.right))))
    const inversions = new Set(draws.map((t) => `${t.right[1] - t.right[0]},${t.right[2] - t.right[0]}`))
    check('Medium: root position and both inversions all come up', inversions.size >= 4, [...inversions].join(' | '))
  }
  if (d.id === 5) check('Advanced: melody 1 to 2.5 octaves above the bass', draws.every((t) => { const g = t.right[0] - t.left[0]; return g >= 12 && g <= 31 }))
  if (d.id >= 6) {
    check(`${d.name}: both hands play one chord (left-hand notes are tones of the right-hand chord)`,
      draws.every((t) => { const r = pcSet(t.right); return t.left.every((m) => r.includes(pc(m))) }))
    check(`${d.name}: hands no more than two octaves apart`, draws.every((t) => t.right[0] - t.left.at(-1) <= 24))
    const nonRoot = draws.filter((t) => { // bass is not the chord root -> inversion. Root = lowest note of RH in root position, approximated via the voicing check
      const r = pcSet(t.right)
      return !r.some((root) => [[0, 4, 7], [0, 3, 7], [0, 3, 6], [0, 4, 8], [0, 2, 7], [0, 5, 7], [0, 4, 7, 11], [0, 3, 7, 10], [0, 4, 7, 10]]
        .some((sh) => sh.length === r.length && pcSet(sh.map((x) => x + root)).join() === r.join() && root === pc(t.left[0])))
    }).length
    check(`${d.name}: some chords have the 3rd or 5th in the bass (inversions)`, nonRoot > N * 0.1 && nonRoot < N * 0.5, `${(nonRoot / N * 100).toFixed(0)}%`)
  }
}

console.log('\nVoicings')
check('major, 1st inversion = E G C shape [0,3,8]', voicing([0, 4, 7], 1).join() === '0,3,8')
check('dominant 7th, 3rd inversion = [0,2,6,9]', voicing([0, 4, 7, 10], 3).join() === '0,2,6,9')

console.log('\nAnswer matching')
const C_MAJ = { left: [48], right: [60, 64, 67] }
check('exact notes, any order', isMatch([67, 48, 64, 60], C_MAJ))
check('a missing note is not a match', !isMatch([48, 60, 64], C_MAJ))
check('an extra note is not a match', !isMatch([48, 60, 64, 67, 72], C_MAJ))
check('wrong octave is not a match', !isMatch([36, 60, 64, 67], C_MAJ))
check('wrong octave matches with Any octave', isMatch([36, 60, 64, 67], C_MAJ, true))
check('Any octave still needs the right note names', !isMatch([36, 60, 64, 69], C_MAJ, true))
check('single note', isMatch([61], { left: [], right: [61] }) && !isMatch([62], { left: [], right: [61] }))

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
