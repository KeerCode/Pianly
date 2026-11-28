import { useState, useRef, useEffect, useCallback } from 'react'
import { SplendidGrandPiano } from 'smplr'
import { enableMidi, listenToDevice } from '../input/midiInput'
import { startBasicPitchDetection, loadBasicPitchModel } from '../input/pitchDetector'
import { noteNameToMidi, midiToNoteName } from '../utils/noteConversion'
import { isMobile } from '../lib/platform'
import { useStoredSetting } from '../lib/storedSetting'
import { EAR_DIFFICULTIES, generateEarTarget, targetNotes, isMatch } from '../practice/earTargets'
import Background from '../Background'
import { useTheme } from '../ThemeContext'

/*
 * Ear Practice: a big button plays a random note or chord (Space plays it too);
 * the player finds it on the keyboard. Wrong -> a Hint button appears. Right ->
 * the next one plays straight away. Targets come from src/practice/earTargets.js.
 *
 * A guess is everything pressed from the first key down until all keys are up
 * (so a chord doesn't have to land at one instant). It is right as soon as it
 * holds exactly the target, and wrong if all keys come up without that.
 */

const MIDDLE_C = 60
const PROMPT_SEC = 1.8    // how long the target sounds
const REF_GAP_SEC = 1.1   // reference C, then the target this much later
const NEXT_DELAY_MS = 900 // after a right answer, until the next one plays
const MIC_TAIL_MS = 500   // mic: ignore what it hears this long after the prompt ends (the piano's own ring)
const SWITCH_OFF = 'oklch(0.36 0.02 270)'
const DIFF_IDS = EAR_DIFFICULTIES.map((d) => d.id)

// ── Piano (own AudioContext, created on the first user gesture) ──────────────
function createPiano() {
  let ctx = null
  let piano = null
  let loading = null
  const ensure = () => {
    if (!ctx) {
      ctx = new AudioContext()
      piano = new SplendidGrandPiano(ctx, { decayTime: 3 })
      loading = piano.load.then(() => piano).catch((err) => { console.error('[EarPractice] piano load failed', err); return null })
    }
  }
  return {
    load() { ensure(); return loading },
    async ready() {
      ensure()
      if (ctx.state === 'suspended') await ctx.resume()
      return loading
    },
    /** notes together at `at` seconds from now */
    chord(notes, at = 0, dur = PROMPT_SEC) {
      if (!piano || !ctx) return
      const t = ctx.currentTime + at
      for (const n of notes) piano.start({ note: n, velocity: 80, time: t, duration: dur })
    },
    /** a held key: returns stop() */
    key(note) {
      if (!piano || !ctx) return () => {}
      return piano.start({ note, velocity: 85, time: ctx.currentTime })
    },
    stopAll() { piano?.stop() },
    close() { piano?.stop(); ctx?.close(); ctx = null; piano = null; loading = null },
  }
}

const names = (notes) => notes.map(midiToNoteName).join(' + ')

/** A settings switch row. */
function Toggle({ on, set, label, sub }) {
  return (
    <button onClick={() => set(!on)} role="switch" aria-checked={on}
      className="flex items-center justify-between gap-4 w-full p-3 rounded-xl text-left cursor-pointer"
      style={{ border: '1px solid var(--border)' }}>
      <div>
        <div className="text-sm font-medium" style={{ color: 'var(--ink)' }}>{label}</div>
        <div className="text-xs mt-0.5" style={{ color: 'var(--sub)' }}>{sub}</div>
      </div>
      <div className="w-10 h-6 rounded-full relative shrink-0 transition-colors" style={{ background: on ? 'var(--accent)' : SWITCH_OFF }}>
        <div className={`absolute top-1 w-4 h-4 rounded-full bg-white transition-all ${on ? 'left-5' : 'left-1'}`} />
      </div>
    </button>
  )
}

/** The hints for a target, revealed one per click. */
function hintsFor(target) {
  const all = targetNotes(target)
  if (all.length === 1) {
    const m = all[0]
    const black = [1, 3, 6, 8, 10].includes(m % 12)
    return [
      { text: m === MIDDLE_C ? 'It is middle C itself' : m > MIDDLE_C ? 'Higher than middle C (listen: C, then the note)' : 'Lower than middle C (listen: C, then the note)', play: 'reference' },
      { text: black ? 'It is a black key' : 'It is a white key' },
      { text: `It is ${midiToNoteName(m)}` },
    ]
  }
  const hands = target.left.length ? 'both hands' : 'one hand'
  return [
    { text: `${all.length} notes, ${hands} (listen: one at a time, low to high)`, play: 'spread' },
    { text: `Lowest note: ${midiToNoteName(all[0])}` },
    { text: `It is ${names(all)}` },
  ]
}

export default function EarPractice() {
  const { theme } = useTheme()

  // ── Settings (remembered) ──
  const [difficulty, setDifficulty] = useStoredSetting('nf-ear-difficulty', 1, DIFF_IDS)
  const [storedInput, setInputMethod] = useStoredSetting('nf-ear-input', isMobile ? 'mic' : 'midi', ['midi', 'mic'])
  const inputMethod = isMobile ? 'mic' : storedInput
  const [anyOctave, setAnyOctave] = useStoredSetting('nf-ear-any-octave', false)
  const [reference, setReference] = useStoredSetting('nf-ear-reference', true)
  const [hearKeys, setHearKeys] = useStoredSetting('nf-ear-hear-keys', true)

  // ── Game state ──
  const [screen, setScreen] = useState('start')      // 'start' | 'playing'
  const [target, setTarget] = useState(null)
  const [heard, setHeard] = useState(false)          // has this target been played yet?
  const [feedback, setFeedback] = useState(null)     // 'right' | 'wrong' | null
  const [lastWrong, setLastWrong] = useState(null)   // notes of the last wrong guess
  const [wrongCount, setWrongCount] = useState(0)
  const [hintLevel, setHintLevel] = useState(0)      // hints revealed for this target
  const [stats, setStats] = useState({ correct: 0, firstTry: 0, streak: 0 })
  const [inputError, setInputError] = useState(null)

  // ── Refs read by input callbacks ──
  const pianoRef = useRef(null)
  const targetRef = useRef(null)
  const heardRef = useRef(false)
  const wrongCountRef = useRef(0)
  const heldRef = useRef(new Set())      // keys down now
  const attemptRef = useRef(new Set())   // keys pressed in the current guess
  const advancingRef = useRef(false)     // a right answer is moving on
  const micQuietUntilRef = useRef(0)     // mic: ignore input until this time (our own sound)
  const keySoundsRef = useRef(new Map()) // midi -> stop() of a key's sound
  const feedbackTimerRef = useRef(null)
  const nextTimerRef = useRef(null)
  const settingsRef = useRef({})
  settingsRef.current = { anyOctave, reference, hearKeys, inputMethod }

  const piano = () => (pianoRef.current ??= createPiano())
  useEffect(() => () => {
    clearTimeout(feedbackTimerRef.current)
    clearTimeout(nextTimerRef.current)
    pianoRef.current?.close()
    pianoRef.current = null
  }, [])

  // ── Sound ──
  /** Play the target (after the reference C when that setting is on). */
  const playPrompt = useCallback(async (tgt = targetRef.current) => {
    if (!tgt) return
    const p = piano()
    if (!(await p.ready())) return
    p.stopAll()
    const notes = targetNotes(tgt)
    let at = 0
    if (settingsRef.current.reference) { p.chord([MIDDLE_C], 0, 0.9); at = REF_GAP_SEC }
    p.chord(notes, at)
    micQuietUntilRef.current = performance.now() + (at + PROMPT_SEC) * 1000 + MIC_TAIL_MS
    heardRef.current = true
    setHeard(true)
  }, [])

  const playHintSound = useCallback(async (kind) => {
    const tgt = targetRef.current
    const p = piano()
    if (!tgt || !(await p.ready())) return
    p.stopAll()
    const notes = targetNotes(tgt)
    let end = 0
    if (kind === 'reference') {
      p.chord([MIDDLE_C], 0, 0.9)
      p.chord(notes, REF_GAP_SEC, 1.2)
      end = REF_GAP_SEC + 1.2
    } else if (kind === 'spread') {
      notes.forEach((n, i) => p.chord([n], i * 0.5, 0.9))
      end = (notes.length - 1) * 0.5 + 0.9
    }
    micQuietUntilRef.current = performance.now() + end * 1000 + MIC_TAIL_MS
  }, [])

  // ── Targets ──
  const newTarget = useCallback(() => {
    const tgt = generateEarTarget(difficulty)
    targetRef.current = tgt
    heardRef.current = false
    wrongCountRef.current = 0
    attemptRef.current.clear()
    setTarget(tgt)
    setHeard(false)
    setWrongCount(0)
    setHintLevel(0)
    setLastWrong(null)
    return tgt
  }, [difficulty])

  const flash = (kind) => {
    clearTimeout(feedbackTimerRef.current)
    setFeedback(kind)
    feedbackTimerRef.current = setTimeout(() => setFeedback(null), kind === 'right' ? NEXT_DELAY_MS : 700)
  }

  // ── Judging a guess ──
  const onRight = useCallback(() => {
    advancingRef.current = true
    attemptRef.current.clear()
    const firstTry = wrongCountRef.current === 0
    setStats((s) => ({ correct: s.correct + 1, firstTry: s.firstTry + (firstTry ? 1 : 0), streak: firstTry ? s.streak + 1 : 0 }))
    flash('right')
    clearTimeout(nextTimerRef.current)
    nextTimerRef.current = setTimeout(() => {
      const tgt = newTarget()
      advancingRef.current = false
      playPrompt(tgt)
    }, NEXT_DELAY_MS)
  }, [newTarget, playPrompt])

  const onWrong = useCallback((played) => {
    wrongCountRef.current++
    setWrongCount(wrongCountRef.current)
    setLastWrong(played)
    setStats((s) => ({ ...s, streak: 0 }))
    flash('wrong')
  }, [])

  const press = useCallback((m) => {
    if (settingsRef.current.inputMethod === 'mic' && performance.now() < micQuietUntilRef.current) return
    heldRef.current.add(m)
    if (settingsRef.current.inputMethod === 'midi' && settingsRef.current.hearKeys && pianoRef.current) {
      keySoundsRef.current.get(m)?.()
      keySoundsRef.current.set(m, pianoRef.current.key(m))
    }
    if (advancingRef.current || !heardRef.current || !targetRef.current) return
    attemptRef.current.add(m)
    if (isMatch(attemptRef.current, targetRef.current, settingsRef.current.anyOctave)) onRight()
  }, [onRight])

  const release = useCallback((m) => {
    heldRef.current.delete(m)
    keySoundsRef.current.get(m)?.()
    keySoundsRef.current.delete(m)
    if (heldRef.current.size > 0 || attemptRef.current.size === 0) return
    const played = [...attemptRef.current].sort((a, b) => a - b)
    attemptRef.current.clear()
    if (!advancingRef.current) onWrong(played)
  }, [onWrong])

  // ── MIDI ──
  useEffect(() => {
    if (screen !== 'playing' || inputMethod !== 'midi') return
    let stop = null
    let cancelled = false
    ;(async () => {
      const { inputs } = await enableMidi()
      if (cancelled) return
      if (!inputs.length) { setInputError('Connect a MIDI keyboard to answer.'); return }
      setInputError(null)
      stop = await listenToDevice(
        inputs[0].id,
        (name) => { const m = noteNameToMidi(name); if (m != null) press(m) },
        (name) => { const m = noteNameToMidi(name); if (m != null) release(m) },
      )
      if (cancelled) stop?.()
    })()
    return () => {
      cancelled = true
      stop?.()
      heldRef.current.clear()
      attemptRef.current.clear()
      for (const s of keySoundsRef.current.values()) s()
      keySoundsRef.current.clear()
    }
  }, [screen, inputMethod, press, release])

  // ── Microphone: a note appearing is a press, one fading out a release ──
  useEffect(() => {
    if (screen !== 'playing' || inputMethod !== 'mic') return
    let stop = null
    let cancelled = false
    loadBasicPitchModel()
    startBasicPitchDetection((noteNames) => {
      const now = new Set((noteNames ?? []).map(noteNameToMidi).filter((m) => m != null))
      if (performance.now() < micQuietUntilRef.current) { heldRef.current = now; return } // our own sound
      for (const m of now) if (!heldRef.current.has(m)) press(m)
      for (const m of [...heldRef.current]) if (!now.has(m)) release(m)
    })
      .then((s) => { if (cancelled) s?.(); else { stop = s; setInputError(null) } })
      .catch(() => setInputError('Microphone unavailable. Allow access, or switch to MIDI.'))
    return () => {
      cancelled = true
      stop?.()
      heldRef.current = new Set()
      attemptRef.current.clear()
    }
  }, [screen, inputMethod, press, release])

  // ── Space plays the sound ──
  useEffect(() => {
    if (screen !== 'playing') return
    const onKey = (e) => {
      if (e.code !== 'Space' || e.repeat) return
      e.preventDefault()
      if (!advancingRef.current) playPrompt()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [screen, playPrompt])

  const start = () => {
    piano().load() // start fetching samples now
    setStats({ correct: 0, firstTry: 0, streak: 0 })
    advancingRef.current = false
    newTarget()
    setScreen('playing')
  }

  const exit = () => {
    clearTimeout(nextTimerRef.current)
    clearTimeout(feedbackTimerRef.current)
    pianoRef.current?.stopAll()
    advancingRef.current = false
    setFeedback(null)
    setScreen('start')
  }

  const showHint = () => {
    const hints = hintsFor(targetRef.current)
    const h = hints[hintLevel]
    if (!h) return
    setHintLevel(hintLevel + 1)
    if (h.play) playHintSound(h.play)
  }

  const blurAfter = (fn) => (e) => { e.currentTarget.blur(); fn() } // so Space doesn't re-click the button

  // ─── Start screen ──────────────────────────────────────────────────────────
  if (screen === 'start') {
    return (
      <div className="min-h-screen text-white relative overflow-hidden" style={{ backgroundColor: theme.bg }}>
        <Background />
        <div className="relative z-10 flex flex-col items-center justify-center min-h-screen p-6 [@media(max-height:500px)]:justify-start [@media(max-height:500px)]:py-2">
          <button onClick={() => { window.location.hash = '#/' }}
            className="absolute top-5 left-5 text-sm flex items-center gap-1.5 cursor-pointer" style={{ color: 'var(--sub)' }}>
            <svg width="14" height="14" viewBox="0 0 20 20" fill="none"><path d="M12.5 15L7.5 10L12.5 5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg>
            Home
          </button>

          <div className="text-center mb-8 [@media(max-height:500px)]:mb-2">
            <h1 className="text-4xl [@media(max-height:500px)]:text-2xl font-bold tracking-tight mb-1" style={{ color: 'var(--ink)' }}>Ear Practice</h1>
            <p className="text-sm" style={{ color: 'var(--sub)' }}>Hear it, then find it on the keys</p>
          </div>

          <div className="w-full max-w-xl mb-6 [@media(max-height:500px)]:mb-2">
            <p className="text-[10px] uppercase tracking-widest mb-3 text-center" style={{ color: 'var(--sub)', opacity: 0.6 }}>Difficulty</p>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {EAR_DIFFICULTIES.map((d) => (
                <button key={d.id} onClick={() => setDifficulty(d.id)}
                  className="p-3 [@media(max-height:500px)]:p-1.5 rounded-xl border text-left cursor-pointer transition-all"
                  style={difficulty === d.id
                    ? { borderColor: 'var(--accent)', background: 'rgba(0,255,200,0.1)', color: 'var(--ink)' }
                    : { borderColor: 'var(--border)', background: 'rgba(255,255,255,0.02)', color: 'var(--sub)' }}>
                  <div className="text-sm font-semibold">{d.name}</div>
                  <div className="text-[11px] opacity-60 mt-0.5 leading-tight">{d.desc}</div>
                </button>
              ))}
            </div>
          </div>

          <div className="w-full max-w-xl flex flex-col gap-2 mb-8 [@media(max-height:500px)]:mb-2">
            {!isMobile && (
              <div className="flex rounded-lg overflow-hidden text-sm font-medium" style={{ border: '1px solid var(--border)' }}>
                {[['midi', 'MIDI Keyboard'], ['mic', 'Microphone']].map(([id, label]) => (
                  <button key={id} onClick={() => setInputMethod(id)} className="flex-1 px-3 py-2 cursor-pointer transition-colors"
                    style={inputMethod === id ? { background: 'rgba(0,255,200,0.1)', color: 'var(--ink)' } : { color: 'var(--sub)' }}>
                    {label}
                  </button>
                ))}
              </div>
            )}
            <div className="grid sm:grid-cols-2 gap-2">
              <Toggle on={reference} set={setReference} label="Play middle C first" sub="A reference to hear the note against" />
              <Toggle on={anyOctave} set={setAnyOctave} label="Any octave" sub="The right notes in any octave count" />
              {inputMethod === 'midi' && (
                <Toggle on={hearKeys} set={setHearKeys} label="Hear the keys I press" sub="Turn off if your keyboard has its own sound" />
              )}
            </div>
          </div>

          <button onClick={start} className="px-14 py-3.5 rounded-xl text-base font-bold cursor-pointer" style={{ background: 'var(--accent)', color: '#000' }}>
            Start
          </button>
        </div>
      </div>
    )
  }

  // ─── Playing screen: one big button ───────────────────────────────────────
  const diff = EAR_DIFFICULTIES.find((d) => d.id === difficulty)
  const hints = target ? hintsFor(target) : []
  const ring = feedback === 'right' ? 'var(--accent)' : feedback === 'wrong' ? '#e07878' : 'var(--border)'

  return (
    <div className="min-h-screen text-white flex flex-col relative overflow-hidden" style={{ backgroundColor: theme.bg }}>
      <Background />

      <div className="relative z-10 flex items-center justify-between px-5 py-3" style={{ borderBottom: '1px solid var(--border)' }}>
        <button onClick={exit} className="text-sm flex items-center gap-1.5 cursor-pointer" style={{ color: 'var(--sub)' }}>
          <svg width="14" height="14" viewBox="0 0 20 20" fill="none"><path d="M12.5 15L7.5 10L12.5 5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg>
          Exit
        </button>
        <span className="text-xs" style={{ color: 'var(--sub)', opacity: 0.7 }}>{diff?.name} · {diff?.desc}</span>
        <span className="text-xs tabular-nums" style={{ color: 'var(--sub)' }}>
          <span style={{ color: 'var(--ink)', fontWeight: 600 }}>{stats.correct}</span> right
          {stats.streak > 1 && <> · streak <span style={{ color: 'var(--accent)', fontWeight: 600 }}>{stats.streak}</span></>}
        </span>
      </div>

      <div className="relative z-10 flex-1 flex flex-col items-center justify-center gap-6 px-6">
        <button
          onClick={blurAfter(() => { if (!advancingRef.current) playPrompt() })}
          aria-label={heard ? 'Play the sound again' : 'Play the sound'}
          className="rounded-full flex items-center justify-center cursor-pointer transition-all active:scale-95"
          style={{
            width: 'min(42vw, 42vh, 220px)', height: 'min(42vw, 42vh, 220px)',
            background: feedback === 'right' ? 'rgba(0,255,200,0.18)' : 'rgba(0,255,200,0.07)',
            border: `3px solid ${ring}`,
            boxShadow: feedback === 'right' ? '0 0 48px rgba(0,255,200,0.35)' : '0 12px 40px rgba(0,0,0,0.45)',
            color: 'var(--accent)',
          }}>
          {heard ? (
            <svg width="38%" height="38%" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M11 5L6 9H2v6h4l5 4V5z"/><path d="M15.54 8.46a5 5 0 010 7.07"/><path d="M19.07 4.93a10 10 0 010 14.14"/>
            </svg>
          ) : (
            <svg width="40%" height="40%" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
          )}
        </button>

        <div className="text-center min-h-[4.5rem] flex flex-col items-center gap-2">
          {feedback === 'right' ? (
            <p className="text-lg font-semibold" style={{ color: 'var(--accent)' }}>Correct!</p>
          ) : !heard ? (
            <p className="text-sm" style={{ color: 'var(--sub)' }}>Press the button or <kbd className="px-1.5 py-0.5 rounded text-xs" style={{ border: '1px solid var(--border)' }}>Space</kbd> to hear it</p>
          ) : lastWrong ? (
            <p className="text-sm" style={{ color: '#e07878' }}>Not quite. You played {names(lastWrong)}</p>
          ) : (
            <p className="text-sm" style={{ color: 'var(--sub)' }}>Now play it. <kbd className="px-1.5 py-0.5 rounded text-xs" style={{ border: '1px solid var(--border)' }}>Space</kbd> to hear it again</p>
          )}
          {inputError && <p className="text-xs" style={{ color: '#e07878' }}>{inputError}</p>}
        </div>

        {wrongCount > 0 && feedback !== 'right' && (
          <div className="flex flex-col items-center gap-2 max-w-md text-center">
            {hints.slice(0, hintLevel).map((h, i) => (
              <p key={i} className="text-sm" style={{ color: 'var(--ink)', opacity: i === hintLevel - 1 ? 1 : 0.6 }}>{h.text}</p>
            ))}
            {hintLevel < hints.length && (
              <button onClick={blurAfter(showHint)} className="mt-1 px-5 py-2 rounded-lg text-sm font-semibold cursor-pointer"
                style={{ border: '1.5px solid var(--accent)', color: 'var(--accent)' }}>
                {hintLevel === 0 ? 'Hint' : 'Another hint'}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
