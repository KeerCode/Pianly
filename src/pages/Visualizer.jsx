import { useState, useRef, useEffect, useCallback, useMemo } from 'react'
import { unzipSync } from 'fflate'
import { parseNoteTimeline, tickToSec as tempoMapTickToSec } from '../parsers/parseTimeline'
import { PracticeSession } from '../practice/practiceGate'
import { parseMidiFile } from '../parsers/parseMidi'
import { DEMO_PIECES, loadDemoScore } from '../data/demoScores'
import { SplendidGrandPiano } from 'smplr'
import { enableMidi } from '../input/midiInput'
import { isMobile } from '../lib/platform'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import Background from '../Background'
import { midiToNoteName, noteNameToMidi } from '../utils/noteConversion'
import { useStoredSetting } from '../lib/storedSetting'

// Preset swatches used on mobile, where the native colour dialog would pull
// the system bars in and reflow the page.
const SWATCH_COLORS = ['#3b82f6', '#22c55e', '#ef4444', '#f97316', '#eab308', '#a855f7', '#ec4899', '#06b6d4']

function ColorSwatches({ value, onChange }) {
  const current = (value || '').toLowerCase()
  return (
    <div className="flex flex-wrap gap-1.5">
      {SWATCH_COLORS.map(c => (
        <button
          key={c}
          type="button"
          aria-label={c}
          onClick={() => onChange(c)}
          className="w-[30px] h-[30px] rounded-full cursor-pointer"
          style={{
            background: c,
            outline: current === c ? '2px solid var(--ink)' : 'none',
            outlineOffset: current === c ? '2px' : '0',
          }}
        />
      ))}
    </div>
  )
}

/** A row of mutually exclusive options (one is always picked). */
function Segmented({ options, value, onChange, disabled = false, label }) {
  return (
    <div role="radiogroup" aria-label={label} aria-disabled={disabled || undefined}
      className="flex rounded-lg overflow-hidden text-xs font-medium"
      style={{border:'1px solid var(--border)', opacity: disabled ? 0.4 : 1}}>
      {options.map(([v, text, title]) => (
        <button key={v} type="button" role="radio" aria-checked={value === v} title={title}
          disabled={disabled} onClick={() => onChange(v)}
          className="flex-1 px-2.5 py-1.5 transition-colors cursor-pointer disabled:cursor-not-allowed"
          style={value === v ? {background:'rgba(0,255,200,0.12)',color:'var(--accent)'} : {color:'var(--sub)'}}>
          {text}
        </button>
      ))}
    </div>
  )
}

/** On/off switch row. */
function Toggle({ on, onChange, label }) {
  return (
    <button type="button" role="switch" aria-checked={on} onClick={() => onChange(!on)}
      className="flex items-center justify-between w-full gap-3 cursor-pointer">
      <span className="text-xs font-medium" style={{color:'var(--ink)'}}>{label}</span>
      <span className="w-9 h-5 rounded-full relative transition-colors shrink-0" style={{background: on ? 'var(--accent)' : 'var(--panel)', border:'1px solid var(--border)'}}>
        <span className={`absolute top-0.5 w-3.5 h-3.5 rounded-full bg-white transition-all ${on ? 'left-[18px]' : 'left-0.5'}`} />
      </span>
    </button>
  )
}

// ---------------------------------------------------------------------------
// Piano keyboard layout
// ---------------------------------------------------------------------------
const FIRST_MIDI = 21  // A0
const LAST_MIDI = 108  // C8
const BLACK_KEY_SET = new Set([1, 3, 6, 8, 10])
const WHITE_KEY_H_RATIO = 0.22
const BLACK_KEY_H_RATIO = 0.6

function isBlackKey(midi) {
  return BLACK_KEY_SET.has(midi % 12)
}

let WHITE_KEY_COUNT = 0
for (let m = FIRST_MIDI; m <= LAST_MIDI; m++) {
  if (!isBlackKey(m)) WHITE_KEY_COUNT++
}

function buildKeyLayout(canvasWidth) {
  const whiteW = canvasWidth / WHITE_KEY_COUNT
  const blackW = whiteW * 0.65
  const layout = {}
  let wi = 0
  for (let midi = FIRST_MIDI; midi <= LAST_MIDI; midi++) {
    if (!isBlackKey(midi)) { layout[midi] = { x: wi * whiteW, width: whiteW, black: false }; wi++ }
  }
  for (let midi = FIRST_MIDI; midi <= LAST_MIDI; midi++) {
    if (isBlackKey(midi)) {
      const prev = layout[midi - 1]
      if (prev) layout[midi] = { x: prev.x + prev.width - blackW / 2, width: blackW, black: true }
    }
  }
  return layout
}

function darkenColor(hex, factor) {
  const r = parseInt(hex.slice(1, 3), 16)
  const g = parseInt(hex.slice(3, 5), 16)
  const b = parseInt(hex.slice(5, 7), 16)
  return `#${Math.round(r*factor).toString(16).padStart(2,'0')}${Math.round(g*factor).toString(16).padStart(2,'0')}${Math.round(b*factor).toString(16).padStart(2,'0')}`
}

/**
 * A note name on a piano key, anchored at its bottom edge. Uses one line
 * ("C♯4") when it fits the key, otherwise pitch over octave, so it stays
 * readable on narrow (black) keys.
 */
function drawKeyName(ctx, name, cx, bottomY, maxW, color) {
  const m = name.match(/^([A-G])([#b]?)(-?\d+)$/)
  const pitch = m ? m[1] + (m[2] === '#' ? '♯' : m[2] === 'b' ? '♭' : '') : name
  const octave = m ? m[3] : ''
  ctx.fillStyle = color
  ctx.textAlign = 'center'; ctx.textBaseline = 'bottom'
  let size = Math.max(6, Math.min(11, Math.floor(maxW * 0.5)))
  ctx.font = `600 ${size}px system-ui, sans-serif`
  if (ctx.measureText(pitch + octave).width <= maxW - 2) {
    ctx.fillText(pitch + octave, cx, bottomY)
    return
  }
  size = Math.max(6, Math.min(11, Math.floor(maxW * 0.62)))
  ctx.font = `600 ${size}px system-ui, sans-serif`
  ctx.fillText(octave, cx, bottomY)
  ctx.fillText(pitch, cx, bottomY - size - 1)
}

// ---------------------------------------------------------------------------
// Synth
// ---------------------------------------------------------------------------
function createSynth() {
  let audioCtx = null
  let piano = null
  let loadPromise = null

  function ensureCtx() {
    if (!audioCtx) audioCtx = new AudioContext()
    return audioCtx
  }

  // Returns a Promise that resolves once the AudioContext is running
  async function ensureReady() {
    ensureCtx()
    if (audioCtx.state === 'suspended') await audioCtx.resume()
  }

  function ensurePiano() {
    if (piano) return loadPromise
    ensureCtx()
    piano = new SplendidGrandPiano(audioCtx, { decayTime: 8 })
    loadPromise = piano.load
      .then(() => piano)
      .catch((err) => { console.error('[Visualizer] Piano load failed:', err); return null })
    return loadPromise
  }

  function noteOn(midi) {
    ensurePiano().then((p) => {
      if (!p) return
      // Schedule at the current audio clock time for tight sync
      p.start({ note: midi, velocity: 100, time: audioCtx.currentTime })
    })
  }

  function stopAll() { if (piano) piano.stop() }

  function close() {
    stopAll()
    if (audioCtx) { audioCtx.close(); audioCtx = null }
    piano = null; loadPromise = null
  }

  function getCtx() { return audioCtx }

  return { noteOn, stopAll, close, ensurePiano, ensureReady, getCtx }
}

// ---------------------------------------------------------------------------
// Defaults & constants
// ---------------------------------------------------------------------------
const DEFAULT_RIGHT_COLOR = '#3b82f6'
const DEFAULT_LEFT_COLOR  = '#22c55e'
const DEFAULT_PLAYBACK_SPEED = 1.0
// Settings > Show Note Names
const NAME_PLACES = ['keyboard', 'falling', 'both']   // where the names go
const KEY_NAME_SCOPES = ['used', 'all']               // on the keyboard: keys in use, or every key
const KEY_LABEL_MODES = ['all', 'c3', 'none']         // C markers, when names are not on the keyboard
const FALL_PX_PER_SEC = 200   // pixels per second of SCORE time; the speed setting changes how
                              // fast score time passes, so bars fall slower/faster, same length
const REWIND_MS = 160         // how long the sheet takes to ease back to a missed note
const CHORD_TICK_WINDOW = 15  // ticks — entries within this range are one chord

// ---------------------------------------------------------------------------
// Visualizer component
// ---------------------------------------------------------------------------
/** Global default BPM (Settings), used when a score has no tempo marking. */
function getDefaultBpm() {
  const v = parseInt(localStorage.getItem('nf-default-bpm'), 10)
  return Number.isFinite(v) && v > 0 ? v : 120
}

export default function Visualizer() {
  // ── Watch mode state ───────────────────────────────────────────────────────
  const [musicXml, setMusicXml] = useState(null)
  const [filename, setFilename] = useState('')
  const [timeline, setTimeline] = useState([])
  const [tempo, setTempo] = useState(120)
  const [tempoMap, setTempoMap] = useState([{ tick: 0, bpm: 120 }])
  const [playing, setPlaying] = useState(false)
  const [showSettings, setShowSettings] = useState(false)
  const [showDemoModal, setShowDemoModal] = useState(false)
  const [playbackSpeed, setPlaybackSpeed] = useState(DEFAULT_PLAYBACK_SPEED)
  const [rightColor, setRightColor] = useState(DEFAULT_RIGHT_COLOR)
  const [leftColor, setLeftColor] = useState(DEFAULT_LEFT_COLOR)
  const [showNoteNames, setShowNoteNames] = useStoredSetting('nf-vis-note-names', true)
  const [namePlace, setNamePlace] = useStoredSetting('nf-vis-note-names-place', 'falling', NAME_PLACES)
  const [keyNameScope, setKeyNameScope] = useStoredSetting('nf-vis-note-names-keys', 'used', KEY_NAME_SCOPES)
  const [keyLabels, setKeyLabels] = useStoredSetting('nf-vis-key-labels', 'all', KEY_LABEL_MODES)
  // The C markers make way for the note names when those are on the keyboard.
  const namesOnKeyboard = showNoteNames && namePlace !== 'falling'
  const [soundEnabled, setSoundEnabled] = useState(true)

  // ── Practice mode state ───────────────────────────────────────────────────
  const [practiceMode, setPracticeMode] = useState(false)
  const [practiceWaiting, setPracticeWaiting] = useState(false) // true = waiting for first keypress to start
  const [practiceStatus, setPracticeStatus] = useState('playing') // 'playing' | 'waiting'
  const [targetNoteNames, setTargetNoteNames] = useState([])     // e.g. ['C4', 'E4']
  const [blockKind, setBlockKind] = useState('play')               // 'play' = notes still needed, 'release' = key to let go of
  const [midiDevices, setMidiDevices] = useState([])
  const [selectedDeviceId, setSelectedDeviceId] = useState(null)

  // ── Refs ──────────────────────────────────────────────────────────────────
  const canvasRef      = useRef(null)
  const fileInputRef   = useRef(null)
  const animRef        = useRef(null)
  const synthRef       = useRef(null)
  const playedNotesRef = useRef(new Set())
  // elapsed / pausedAt are SCORE seconds; they advance at `speed` per real second.
  const playStateRef   = useRef({ playing: false, startTime: 0, elapsed: 0, pausedAt: 0, audioStartTime: null, speed: 1 })
  const settingsRef    = useRef({ playbackSpeed: DEFAULT_PLAYBACK_SPEED, rightColor: DEFAULT_RIGHT_COLOR, leftColor: DEFAULT_LEFT_COLOR, showNoteNames: true, namePlace: 'falling', keyNameScope: 'used', keyLabels: 'all', soundEnabled: true })

  // Practice refs (read inside draw loop — must be refs not state)
  // The gate owns key state and progress (see src/practice/practiceGate.js). The
  // refs below are views onto it so the rest of this file keeps working.
  const sessionRef = useRef(null)
  if (sessionRef.current === null) sessionRef.current = new PracticeSession()
  const heldMidiRef       = useRef(sessionRef.current.held)   // MIDI notes currently held by user
  const practiceModeRef   = useRef(false)        // mirror of practiceMode state
  const practicePausedRef = useRef(false)        // true when practice auto-paused
  const rewindRef         = useRef(null)         // { from, to, startMs }: the sheet easing back to a missed note
  const targetMidiRef     = useRef(new Set())    // notes user must press to resume
  // highest musical tick confirmed so far — lives in the session
  const confirmedTickRef  = useMemo(() => ({
    get current() { return sessionRef.current.confirmedTick },
    set current(v) { sessionRef.current.confirmedTick = v },
  }), [])
  const targetKeyRef      = useRef('')           // last target-name list pushed to the UI (gate thrash)
  const midiStopRef       = useRef(null)         // MIDI unlisten/disconnect fn
  const lastStatusRef     = useRef('playing')    // gate setPracticeStatus to avoid thrash
  const practiceWaitingRef = useRef(false)       // mirror of practiceWaiting for use inside MIDI handler
  const handlePlayRef     = useRef(null)         // ref to handlePlay for use inside MIDI handler

  // ── Sync settings ref ─────────────────────────────────────────────────────
  useEffect(() => {
    settingsRef.current = { playbackSpeed, rightColor, leftColor, showNoteNames, namePlace, keyNameScope, keyLabels, soundEnabled }
  }, [playbackSpeed, rightColor, leftColor, showNoteNames, namePlace, keyNameScope, keyLabels, soundEnabled])

  // ── Sync practiceMode ref ─────────────────────────────────────────────────
  useEffect(() => { practiceModeRef.current = practiceMode }, [practiceMode])
  useEffect(() => { practiceWaitingRef.current = practiceWaiting }, [practiceWaiting])

  // ── File parse ────────────────────────────────────────────────────────────
  useEffect(() => {
    if (!musicXml) { setTimeline([]); return }
    if (musicXml instanceof ArrayBuffer) {
      const header = new Uint8Array(musicXml, 0, 4)
      const isMidi = header[0] === 0x4D && header[1] === 0x54 && header[2] === 0x68 && header[3] === 0x64
      if (isMidi) {
        try {
          const result = parseMidiFile(musicXml)
          setTimeline(result.timeline); setTempo(result.tempo); setTempoMap(result.tempoMap)
        } catch (err) { console.error('[Visualizer] MIDI parse error:', err) }
        return
      }
      // MXL (ZIP) — unzip first, then parse inner XML
      const isMxl = header[0] === 0x50 && header[1] === 0x4b
      try {
        let xmlStr
        if (isMxl) {
          const files = unzipSync(new Uint8Array(musicXml))
          const containerBytes = files['META-INF/container.xml']
          const containerStr = new TextDecoder().decode(containerBytes)
          const m = containerStr.match(/full-path="([^"]+\.xml)"/)
          xmlStr = m ? new TextDecoder().decode(files[m[1]]) : null
        } else {
          xmlStr = new TextDecoder().decode(musicXml)
        }
        if (xmlStr) {
          const result = parseNoteTimeline(xmlStr, getDefaultBpm())
          setTimeline(result.timeline); setTempo(result.tempo); setTempoMap(result.tempoMap)
        }
      } catch (err) { console.error('[Visualizer] XML parse error:', err) }
      return
    }
    if (typeof musicXml === 'string') {
      const result = parseNoteTimeline(musicXml, getDefaultBpm())
      setTimeline(result.timeline); setTempo(result.tempo); setTempoMap(result.tempoMap)
    }
  }, [musicXml])

  // ── Reset practice tracking when file changes ─────────────────────────────
  useEffect(() => {
    sessionRef.current.reset()
    practicePausedRef.current = false
    rewindRef.current = null
    targetMidiRef.current = new Set()
    lastStatusRef.current = 'playing'
    setPracticeStatus('playing')
    setTargetNoteNames([])
  }, [timeline])

  // ── Cleanup on unmount ────────────────────────────────────────────────────
  useEffect(() => {
    return () => {
      synthRef.current?.close()
      if (midiStopRef.current) { midiStopRef.current(); midiStopRef.current = null }
    }
  }, [])

  // ── Pick up song passed via sessionStorage (from home screen Library) ──────
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem('nf-vis-song')
      if (!raw) return
      sessionStorage.removeItem('nf-vis-song')
      const { name, type, data } = JSON.parse(raw)
      setFilename(name)
      if (type === 'binary') {
        const bin = atob(data)
        const buf = new ArrayBuffer(bin.length)
        const view = new Uint8Array(buf)
        for (let i = 0; i < bin.length; i++) view[i] = bin.charCodeAt(i)
        setMusicXml(buf)
      } else {
        setMusicXml(data)
      }
    } catch (e) {
      console.error('[Visualizer] sessionStorage handoff failed:', e)
    }
  }, [])

  // ── Always-on MIDI listening — direct Tauri, no shared singleton ──────────
  // Skipped on mobile: no MIDI backend, Watch mode only.
  useEffect(() => {
    if (isMobile) return
    let cancelled = false
    let unlistenOn = null
    let unlistenOff = null

    async function setup() {
      console.log('[Visualizer] MIDI setup start')

      // Step 1: query devices
      let inputs = []
      try {
        const result = await enableMidi()
        inputs = result.inputs
        console.log(`[Visualizer] Devices found: ${JSON.stringify(inputs)}`)
      } catch (err) {
        console.error('[Visualizer] enableMidi failed:', err)
        return
      }

      if (inputs.length === 0) {
        console.warn('[Visualizer] No MIDI devices — cannot listen')
        return
      }
      if (cancelled) return

      const deviceId = Number(inputs[0].id)
      setMidiDevices(inputs)
      setSelectedDeviceId(inputs[0].id)
      console.log(`[Visualizer] Using device id=${deviceId}`)

      // Step 2: disconnect any previous MIDI session
      try {
        await invoke('disconnect_midi')
        console.log('[Visualizer] disconnect_midi OK')
      } catch (err) {
        console.warn('[Visualizer] disconnect_midi warn (may not have been connected):', err)
      }
      if (cancelled) return

      // Step 3: register raw Tauri event listeners (own refs, not shared singleton)
      try {
        unlistenOn = await listen('midi-note', (event) => {
          const noteName = event.payload?.note ?? event.payload
          const midi = noteNameToMidi(String(noteName))
          if (midi != null) {
            sessionRef.current.noteOn(midi)
            if (practiceWaitingRef.current) {
              practiceWaitingRef.current = false
              setPracticeWaiting(false)
              handlePlayRef.current?.()
            }
          }
        })
      } catch (err) {
        console.error('[Visualizer] listen(midi-note) failed:', err)
        return
      }
      if (cancelled) { unlistenOn?.(); return }

      try {
        unlistenOff = await listen('midi-note-off', (event) => {
          const noteName = event.payload?.note ?? event.payload
          const midi = noteNameToMidi(String(noteName))
          if (midi != null) sessionRef.current.noteOff(midi)
        })
      } catch (err) {
        console.error('[Visualizer] listen(midi-note-off) failed:', err)
      }
      if (cancelled) { unlistenOn?.(); unlistenOff?.(); return }

      try {
        await invoke('connect_midi', { deviceId })
      } catch (err) {
        console.error('[Visualizer] connect_midi failed:', err)
        unlistenOn?.(); unlistenOff?.()
        unlistenOn = null; unlistenOff = null
      }
    }

    setup()

    return () => {
      cancelled = true
      unlistenOn?.(); unlistenOff?.()
      invoke('disconnect_midi').catch(() => {})
      sessionRef.current.clearKeys()
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // ── Practice mode teardown (clear practice state when toggled off) ────────
  useEffect(() => {
    if (!practiceMode) {
      sessionRef.current.clearKeys()
      practicePausedRef.current = false
      rewindRef.current = null
      targetMidiRef.current = new Set()
      if (lastStatusRef.current !== 'playing') {
        lastStatusRef.current = 'playing'
        setPracticeStatus('playing')
        setTargetNoteNames([])
      }
    }
  }, [practiceMode])


  // ---------------------------------------------------------------------------
  // Canvas draw loop
  // ---------------------------------------------------------------------------
  const draw = useCallback((timestamp) => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    const dpr = window.devicePixelRatio || 1

    const rect = canvas.parentElement.getBoundingClientRect()
    const w = rect.width
    const h = rect.height
    if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
      canvas.width = w * dpr; canvas.height = h * dpr
      canvas.style.width = w + 'px'; canvas.style.height = h + 'px'
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

    const { playbackSpeed: speed, rightColor: rColor, leftColor: lColor, showNoteNames, namePlace, keyNameScope, keyLabels, soundEnabled: sound } = settingsRef.current
    const namesOnBars = showNoteNames && namePlace !== 'keyboard'
    const namesOnKeys = showNoteNames && namePlace !== 'falling'
    const ps = playStateRef.current

    if (ps.playing) {
      const audioCtx = synthRef.current?.getCtx?.()
      // Real seconds since play/resume, from the audio clock when there is one
      // (visuals and audio stay locked), else from rAF timestamps.
      let realSec
      if (audioCtx && ps.audioStartTime != null) {
        realSec = audioCtx.currentTime - ps.audioStartTime
      } else {
        if (ps.startTime === 0) ps.startTime = timestamp
        realSec = (timestamp - ps.startTime) / 1000
      }
      ps.elapsed = ps.pausedAt + realSec * ps.speed
      if (speed !== ps.speed) {
        // Speed changed while playing: keep the position, change only the rate.
        ps.pausedAt = ps.elapsed
        ps.speed = speed
        if (audioCtx && ps.audioStartTime != null) ps.audioStartTime = audioCtx.currentTime
        else ps.startTime = timestamp
      }
    } else {
      ps.speed = speed
    }
    let currentTimeSec = ps.elapsed

    const whiteKeyH = Math.max(h * WHITE_KEY_H_RATIO, 60)
    const blackKeyH = whiteKeyH * BLACK_KEY_H_RATIO
    const layout = buildKeyLayout(w)
    const keyboardTop = h - whiteKeyH
    // Everything below is in score seconds: one second of score is always
    // FALL_PX_PER_SEC pixels, and the speed setting only changes how fast the
    // clock above moves through it (bars fall slower or faster, same length).
    const leadInSec = keyboardTop / FALL_PX_PER_SEC

    const rColorDark = darkenColor(rColor, 0.5)
    const lColorDark = darkenColor(lColor, 0.5)

    ctx.fillStyle = '#0a0a0a'
    ctx.fillRect(0, 0, w, h)

    const tMap = ps.tempoMap || [{ tick: 0, bpm: ps.tempo || 120 }]
    const tickToSec = (tick) => tempoMapTickToSec(tick, tMap)

    // Status bar + pulsing key outlines for what the stopped song is waiting for.
    const showWaitingFor = (g) => {
      const releasing = g.missing.length === 0 && g.extras.length > 0
      const wanted = releasing ? [] : g.missing.length ? g.missing : [...g.required]
      const names = (releasing ? g.extras : wanted).map(midiToNoteName)
      targetMidiRef.current = new Set(wanted)
      const key = (releasing ? 'release:' : 'play:') + names.join(',')
      if (lastStatusRef.current !== 'waiting' || key !== targetKeyRef.current) {
        lastStatusRef.current = 'waiting'
        targetKeyRef.current = key
        setPracticeStatus('waiting')
        setBlockKind(releasing ? 'release' : 'play')
        setTargetNoteNames(names)
      }
    }

    // ── Practice gate ───────────────────────────────────────────────────────
    // Runs before any bar is drawn. A note played within the lateness grace
    // costs nothing (see practiceGate). Later than that, the song stops and the
    // whole sheet eases back to the moment the missed notes touched the keys,
    // then waits there until they are played.
    let drawTimeSec = currentTimeSec
    if (practiceModeRef.current && ps.timeline && ps.timeline.length > 0) {
      const startSecOf = (e) => tickToSec(e.tick) + leadInSec
      const endSecOf = (e) => startSecOf(e) + (e.durationSec != null
        ? e.durationSec
        : tickToSec(e.tick + e.duration) - tickToSec(e.tick))
      const g = sessionRef.current.step({
        timeline: ps.timeline,
        nowSec: currentTimeSec,
        startSec: startSecOf,
        endSec: endSecOf,
        noteMidi: noteNameToMidi,
        nowMs: timestamp,
      })
      const done = g.state === 'satisfied' || g.required.size === 0

      if (practicePausedRef.current) {
        if (done) {
          practicePausedRef.current = false
          rewindRef.current = null
          targetMidiRef.current = new Set()
          ps.playing = true
          ps.startTime = 0
        } else {
          showWaitingFor(g)
        }
      } else if (ps.playing && !done && g.overdue) {
        // A user pause (ps.playing false) is never gated.
        ps.playing = false
        ps.pausedAt = g.landSec
        ps.elapsed = g.landSec
        ps.audioStartTime = null
        ps.startTime = 0
        practicePausedRef.current = true
        rewindRef.current = { from: currentTimeSec, to: g.landSec, startMs: timestamp }
        currentTimeSec = g.landSec
        synthRef.current?.stopAll()
        showWaitingFor(g)
      }
      if (!practicePausedRef.current && lastStatusRef.current !== 'playing') {
        lastStatusRef.current = 'playing'
        targetKeyRef.current = ''
        setPracticeStatus('playing')
        setTargetNoteNames([])
      }
      const rw = rewindRef.current
      if (rw) {
        const k = Math.min(1, (timestamp - rw.startMs) / REWIND_MS)
        drawTimeSec = rw.from + (rw.to - rw.from) * (1 - Math.pow(1 - k, 3)) // ease out
        if (k >= 1) rewindRef.current = null
      } else {
        drawTimeSec = currentTimeSec
      }
    }

    const activeKeys = {}

    if (ps.timeline && ps.timeline.length > 0) {
      for (let ei = 0; ei < ps.timeline.length; ei++) {
        const entry = ps.timeline[ei]
        const noteStartSec = tickToSec(entry.tick) + leadInSec
        const noteDurSec = entry.durationSec != null
          ? entry.durationSec
          : tickToSec(entry.tick + entry.duration) - tickToSec(entry.tick)
        const timeUntilLand = noteStartSec - drawTimeSec
        const barBottom = keyboardTop - timeUntilLand * FALL_PX_PER_SEC
        const barH = Math.max(noteDurSec * FALL_PX_PER_SEC, 6)
        const barTop = barBottom - barH

        if (barBottom < -barH) continue
        if (barTop > keyboardTop + 10) continue

        const isRight = entry.hand === 'right'
        const color = isRight ? rColor : lColor
        const colorDark = isRight ? rColorDark : lColorDark

        if (sound && ps.playing && timeUntilLand <= 0.02 && timeUntilLand > -0.1) {
          const noteKey = `${ei}`
          if (!playedNotesRef.current.has(noteKey)) {
            playedNotesRef.current.add(noteKey)
            if (!synthRef.current) synthRef.current = createSynth()
            for (const noteName of entry.notes) {
              const midi = noteNameToMidi(noteName)
              if (midi != null) synthRef.current.noteOn(midi)
            }
          }
        }

        for (const noteName of entry.notes) {
          const midi = noteNameToMidi(noteName)
          if (midi == null || !layout[midi]) continue
          const key = layout[midi]
          const barX = key.x + 1
          const barW = key.width - 2
          const drawTop = Math.max(0, barTop)
          const drawBottom = Math.min(keyboardTop, barBottom)
          const drawH = drawBottom - drawTop
          if (drawH <= 0) continue

          ctx.fillStyle = key.black ? colorDark : color
          ctx.beginPath(); ctx.roundRect(barX, drawTop, barW, drawH, 3); ctx.fill()

          if (namesOnBars && drawH > 16) {
            ctx.fillStyle = '#ffffff'
            ctx.font = `bold ${Math.min(Math.floor(barW * 0.45), 11)}px system-ui, sans-serif`
            ctx.textAlign = 'center'; ctx.textBaseline = 'middle'
            ctx.fillText(noteName, barX + barW / 2, drawTop + Math.min(drawH / 2, 14))
          }

          if (barBottom >= keyboardTop - 2 && barTop < keyboardTop) {
            activeKeys[midi] = { color, dark: colorDark, name: noteName }
          }
        }
      }
    }

    // Practice gating happened above, before the bars were drawn.
    const practMode = practiceModeRef.current
    const heldMidi = heldMidiRef.current
    const practicePaused = practicePausedRef.current
    const targetMidi = targetMidiRef.current

    // Names to draw on the keys (Show Note Names > on the keyboard). Keys a
    // bar is on use the score's spelling (B♭ stays B♭); others use flats.
    let keyNames = null
    if (namesOnKeys) {
      keyNames = new Map()
      if (keyNameScope === 'all') {
        for (let m = FIRST_MIDI; m <= LAST_MIDI; m++) keyNames.set(m, midiToNoteName(m))
      } else {
        for (const m of heldMidi) keyNames.set(m, midiToNoteName(m))
        if (practMode && practicePaused) for (const m of targetMidi) keyNames.set(m, midiToNoteName(m))
      }
      for (const m in activeKeys) keyNames.set(Number(m), activeKeys[m].name)
    }

    // Divider
    ctx.fillStyle = '#333'
    ctx.fillRect(0, keyboardTop - 1, w, 1)

    // ── White keys ──────────────────────────────────────────────────────────
    const whiteW = w / WHITE_KEY_COUNT
    for (let midi = FIRST_MIDI; midi <= LAST_MIDI; midi++) {
      const key = layout[midi]
      if (!key || key.black) continue

      const active = activeKeys[midi]
      let keyFill = active ? active.color : '#f5f5f5'

      if (practMode) {
        const held = heldMidi.has(midi)
        if (held) keyFill = '#eab308'
        else if (!held && active) keyFill = active.color
      } else if (heldMidi.has(midi)) {
        keyFill = '#eab308'
      }

      ctx.fillStyle = keyFill
      ctx.fillRect(key.x, keyboardTop, key.width - 1, whiteKeyH)
      ctx.strokeStyle = '#999'; ctx.lineWidth = 0.5
      ctx.strokeRect(key.x, keyboardTop, key.width - 1, whiteKeyH)

      // Pulsing target outline
      if (practMode && practicePaused && targetMidi.has(midi) && !heldMidi.has(midi)) {
        const pulse = 0.5 + 0.5 * Math.sin(timestamp / 250)
        ctx.strokeStyle = `rgba(212,160,83,${0.55 + pulse * 0.45})`
        ctx.lineWidth = 3
        ctx.strokeRect(key.x + 1.5, keyboardTop + 1.5, key.width - 3.5, whiteKeyH - 3)
      }

      if (keyNames) {
        const name = keyNames.get(midi)
        if (name) drawKeyName(ctx, name, key.x + key.width / 2, keyboardTop + whiteKeyH - 4, key.width - 1,
          keyFill === '#f5f5f5' ? '#555' : keyFill === '#eab308' ? '#1a1a1a' : '#ffffff')
      } else if ((keyLabels === 'all' && midi % 12 === 0) || (keyLabels === 'c3' && midi === 60)) {
        const octave = Math.floor(midi / 12) - 2
        ctx.fillStyle = active ? '#ffffffaa' : '#666'
        ctx.font = `${Math.min(Math.floor(whiteW * 0.5), 11)}px system-ui, sans-serif`
        ctx.textAlign = 'center'; ctx.textBaseline = 'bottom'
        ctx.fillText(`C${octave}`, key.x + key.width / 2, keyboardTop + whiteKeyH - 4)
      }
    }

    // ── Black keys ──────────────────────────────────────────────────────────
    for (let midi = FIRST_MIDI; midi <= LAST_MIDI; midi++) {
      const key = layout[midi]
      if (!key || !key.black) continue

      const active = activeKeys[midi]
      let keyFill = active ? active.dark : '#1a1a1a'

      if (practMode) {
        const held = heldMidi.has(midi)
        if (held) keyFill = '#a16207'
      } else if (heldMidi.has(midi)) {
        keyFill = '#a16207'
      }

      ctx.fillStyle = keyFill
      ctx.fillRect(key.x, keyboardTop, key.width, blackKeyH)
      ctx.strokeStyle = '#444'; ctx.lineWidth = 0.5
      ctx.strokeRect(key.x, keyboardTop, key.width, blackKeyH)

      if (practMode && practicePaused && targetMidi.has(midi) && !heldMidi.has(midi)) {
        const pulse = 0.5 + 0.5 * Math.sin(timestamp / 250)
        ctx.strokeStyle = `rgba(212,160,83,${0.55 + pulse * 0.45})`
        ctx.lineWidth = 2.5
        ctx.strokeRect(key.x + 1.25, keyboardTop + 1.25, key.width - 2.5, blackKeyH - 2.5)
      }

      const name = keyNames?.get(midi)
      if (name) drawKeyName(ctx, name, key.x + key.width / 2, keyboardTop + blackKeyH - 3, key.width,
        keyFill === '#1a1a1a' ? '#bbbbbb' : '#ffffff')
    }

    animRef.current = requestAnimationFrame(draw)
  }, [])

  // ── Animation loop lifecycle ───────────────────────────────────────────────
  useEffect(() => {
    if (timeline.length === 0) return
    playStateRef.current.timeline = timeline
    playStateRef.current.tempo = tempo
    playStateRef.current.tempoMap = tempoMap
    animRef.current = requestAnimationFrame(draw)
    return () => { if (animRef.current) cancelAnimationFrame(animRef.current) }
  }, [timeline, tempo, tempoMap, draw])

  useEffect(() => {
    if (timeline.length > 0 && !playStateRef.current.playing) {
      if (animRef.current) cancelAnimationFrame(animRef.current)
      animRef.current = requestAnimationFrame(draw)
    }
  }, [playbackSpeed, rightColor, leftColor, showNoteNames, namePlace, keyNameScope, keyLabels, draw, timeline])

  // ── Playback handlers ─────────────────────────────────────────────────────
  function resetPracticeState() {
    practicePausedRef.current = false
    rewindRef.current = null
    targetMidiRef.current = new Set()
    sessionRef.current.reset()
    if (lastStatusRef.current !== 'playing') {
      lastStatusRef.current = 'playing'
      setPracticeStatus('playing')
      setTargetNoteNames([])
    }
  }

  async function handlePlay() {
    const ps = playStateRef.current
    if (ps.playing) return
    practiceWaitingRef.current = false
    setPracticeWaiting(false)
    if (soundEnabled && !synthRef.current) {
      synthRef.current = createSynth()
    }
    // Ensure AudioContext is running BEFORE the visual clock starts,
    // so both clocks are aligned from the same moment.
    if (soundEnabled && synthRef.current) {
      await synthRef.current.ensurePiano()
      await synthRef.current.ensureReady()
    }

    if (practiceModeRef.current && ps.timeline && ps.timeline.length > 0) {
      // Compute keyboard geometry to get leadInSec
      const canvas = canvasRef.current
      const h = canvas ? canvas.parentElement.getBoundingClientRect().height : 600
      const whiteKeyH = Math.max(h * WHITE_KEY_H_RATIO, 60)
      const keyboardTop = h - whiteKeyH
      const leadInSec = keyboardTop / FALL_PX_PER_SEC
      const tMap = ps.tempoMap || [{ tick: 0, bpm: ps.tempo || 120 }]
      const tts = (tick) => tempoMapTickToSec(tick, tMap)

      // Find the first unconfirmed note that has already landed (or is landing)
      // at the current paused position
      let rewindTick = null
      for (const entry of ps.timeline) {
        if (entry.tick <= confirmedTickRef.current) continue
        const landTime = tts(entry.tick) + leadInSec
        if (landTime <= ps.elapsed + 0.05) {
          rewindTick = entry.tick
          break
        }
      }

      if (rewindTick !== null) {
        // Rewind 1.5s before that note so bars come back down
        const newElapsed = Math.max(0, tts(rewindTick) + leadInSec - 1.5)
        ps.pausedAt = newElapsed
        // Un-confirm that note and everything after it
        confirmedTickRef.current = rewindTick - 1
        // Clear played-audio tracking for everything at/after the rewind point
        for (let i = 0; i < ps.timeline.length; i++) {
          if (ps.timeline[i].tick >= rewindTick - CHORD_TICK_WINDOW) {
            playedNotesRef.current.delete(`${i}`)
          }
        }
        synthRef.current?.stopAll()
      }

      // Clear any lingering practice-pause state
      practicePausedRef.current = false
      rewindRef.current = null
      targetMidiRef.current = new Set()
      if (lastStatusRef.current !== 'playing') {
        lastStatusRef.current = 'playing'
        setPracticeStatus('playing')
        setTargetNoteNames([])
      }
    } else {
      resetPracticeState()
    }

    ps.playing = true; ps.startTime = 0
    ps.audioStartTime = synthRef.current?.getCtx?.()?.currentTime ?? null
    setPlaying(true)
    if (animRef.current) cancelAnimationFrame(animRef.current)
    animRef.current = requestAnimationFrame(draw)
  }

  function handlePause() {
    const ps = playStateRef.current
    ps.playing = false; ps.pausedAt = ps.elapsed; ps.audioStartTime = null
    practicePausedRef.current = false
    rewindRef.current = null
    setPlaying(false)
    synthRef.current?.stopAll()
  }

  function handleStop() {
    const ps = playStateRef.current
    ps.playing = false; ps.startTime = 0; ps.elapsed = 0; ps.pausedAt = 0; ps.audioStartTime = null
    setPlaying(false)
    playedNotesRef.current.clear()
    synthRef.current?.stopAll()
    resetPracticeState()
    practiceWaitingRef.current = false
    setPracticeWaiting(false)
    if (canvasRef.current && timeline.length > 0) {
      if (animRef.current) cancelAnimationFrame(animRef.current)
      animRef.current = requestAnimationFrame(draw)
    }
  }

  // ── Practice toggle ───────────────────────────────────────────────────────
  function handlePracticeToggle() {
    if (playing) handleStop()
    const turningOn = !practiceModeRef.current
    setPracticeMode(turningOn)
    if (turningOn && timeline.length > 0) {
      setPracticeWaiting(true)
    } else {
      setPracticeWaiting(false)
    }
  }

  // ── File handlers ─────────────────────────────────────────────────────────
  function handleUploadClick() { fileInputRef.current?.click() }

  function handleFileChange(e) {
    const file = e.target.files?.[0]
    if (!file) return
    const lower = file.name.toLowerCase()
    // The mobile file input has no accept filter, so validate by extension.
    if (isMobile && !['.xml', '.musicxml', '.mxl', '.mid', '.midi'].some(ext => lower.endsWith(ext))) {
      e.target.value = ''
      window.alert('Unsupported file type. Choose a .xml, .musicxml, .mxl, .mid or .midi file.')
      return
    }
    setFilename(file.name); handleStop()
    const reader = new FileReader()
    reader.onload = (evt) => setMusicXml(evt.target.result)
    if (lower.endsWith('.mid') || lower.endsWith('.midi') || lower.endsWith('.mxl')) {
      reader.readAsArrayBuffer(file)
    } else {
      reader.readAsText(file)
    }
    e.target.value = ''
  }

  async function handleSelectDemo(piece) {
    setShowDemoModal(false); setFilename(piece.title); handleStop()
    const data = await loadDemoScore(piece)
    setMusicXml(data)
  }

  // Keep handlePlayRef current so the MIDI handler (captured in a closure) can call it
  handlePlayRef.current = handlePlay

  // ---------------------------------------------------------------------------
  // JSX
  // ---------------------------------------------------------------------------
  return (
    <div className="h-screen flex flex-col overflow-hidden relative" style={{ background: 'var(--bg)', color: 'var(--ink)', fontFamily: "'Sora', sans-serif" }}>
      <Background />
      <main className="flex-1 flex flex-col min-h-0 relative z-10">

        {/* ── Header ─────────────────────────────────────────────────────── */}
        <div className="flex items-center justify-between px-4 sm:px-6 py-3 shrink-0" style={{borderBottom:'1px solid var(--border)'}}>
          <div className="flex items-center gap-3">
            <a href="#/" className="transition-colors" style={{color:'var(--sub)'}} aria-label="Home">
              <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
                <path d="M12.5 15L7.5 10L12.5 5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
              </svg>
            </a>
            <svg width="28" height="28" viewBox="0 0 72 72" fill="none" aria-label="Pianly logo">
              <rect x="8" y="20" width="10" height="36" rx="2" fill="white"/>
              <rect x="20" y="20" width="10" height="36" rx="2" fill="white"/>
              <rect x="32" y="20" width="10" height="36" rx="2" fill="white"/>
              <rect x="44" y="20" width="10" height="36" rx="2" fill="white"/>
              <rect x="56" y="20" width="10" height="36" rx="2" fill="white"/>
              <rect x="15" y="20" width="8" height="22" rx="1.5" fill="oklch(0.12 0.025 270)"/>
              <rect x="27" y="20" width="8" height="22" rx="1.5" fill="oklch(0.12 0.025 270)"/>
              <rect x="47" y="20" width="8" height="22" rx="1.5" fill="oklch(0.12 0.025 270)"/>
              <rect x="59" y="20" width="8" height="22" rx="1.5" fill="oklch(0.12 0.025 270)"/>
              <circle cx="58" cy="14" r="4" fill="oklch(0.7 0.2 160)"/>
              <rect x="62" y="4" width="2.5" height="12" rx="1" fill="oklch(0.7 0.2 160)"/>
              <path d="M64.5 4 C64.5 4 70 6 70 9" stroke="oklch(0.7 0.2 160)" strokeWidth="2.5" strokeLinecap="round"/>
            </svg>
            <span className="text-lg font-bold" style={{color:'var(--ink)'}}>Visualizer</span>
            {filename && (
              <span className="text-sm hidden sm:inline" style={{color:'var(--sub)'}}>— {filename}</span>
            )}
          </div>

          <div className="flex items-center gap-2">
            {/* Practice / Watch toggle (Practice is MIDI-only; hidden on mobile) */}
            {timeline.length > 0 && !isMobile && (
              <button
                onClick={handlePracticeToggle}
                className="hidden sm:flex items-center gap-1.5 px-3 h-9 rounded-lg text-xs font-bold transition-all cursor-pointer"
                style={practiceMode
                  ? {background:'var(--accent)',color:'#000',boxShadow:'0 4px 16px rgba(0,255,200,0.25)'}
                  : {border:'1px solid var(--border)',color:'var(--sub)'}}
                title={practiceMode ? 'Switch to Watch Mode' : 'Switch to Practice Mode'}
              >
                {practiceMode ? (
                  <>
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2a10 10 0 100 20A10 10 0 0012 2zm-1 14.5v-9l7 4.5-7 4.5z"/></svg>
                    Practice
                  </>
                ) : (
                  <>
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><circle cx="12" cy="12" r="3"/><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7z"/></svg>
                    Watch
                  </>
                )}
              </button>
            )}

            {timeline.length > 0 && (
              <>
                {/* Sound toggle */}
                <button
                  onClick={() => setSoundEnabled(v => !v)}
                  className="w-9 h-9 flex items-center justify-center rounded-lg transition-colors cursor-pointer"
                  style={soundEnabled
                    ? {border:'1px solid var(--accent)',color:'var(--accent)'}
                    : {border:'1px solid var(--border)',color:'var(--sub)'}}
                  aria-label={soundEnabled ? 'Mute' : 'Unmute'}
                >
                  {soundEnabled ? (
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M19.07 4.93a10 10 0 010 14.14M15.54 8.46a5 5 0 010 7.07"/>
                    </svg>
                  ) : (
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/>
                    </svg>
                  )}
                </button>

                {!playing ? (
                  <button
                    onClick={handlePlay}
                    className="w-9 h-9 flex items-center justify-center rounded-lg cursor-pointer"
                    style={{background:'var(--accent)',color:'#000'}}
                    aria-label="Play"
                  >
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
                  </button>
                ) : (
                  <button
                    onClick={handlePause}
                    className="w-9 h-9 flex items-center justify-center rounded-lg transition-colors cursor-pointer"
                    style={{border:'1px solid var(--border)',color:'var(--sub)'}}
                    aria-label="Pause"
                  >
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                      <rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>
                    </svg>
                  </button>
                )}

                <button
                  onClick={handleStop}
                  className="w-9 h-9 flex items-center justify-center rounded-lg transition-colors cursor-pointer"
                  style={{border:'1px solid var(--border)',color:'var(--sub)'}}
                  aria-label="Stop"
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>
                </button>
              </>
            )}

            <button
              onClick={() => setShowSettings(v => !v)}
              className="w-9 h-9 flex items-center justify-center rounded-lg transition-colors cursor-pointer"
              style={{border:'1px solid var(--border)',color:'var(--sub)'}}
              aria-label="Settings"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="3"/>
                <path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 01-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/>
              </svg>
            </button>
          </div>
        </div>

        {/* ── Practice status bar ─────────────────────────────────────────── */}
        {practiceMode && musicXml && playing && (
          <div className="px-4 py-1.5 shrink-0 text-center transition-colors"
            style={practiceStatus === 'waiting'
              ? {background:'rgba(0,255,200,0.06)',borderBottom:'1px solid rgba(0,255,200,0.25)'}
              : {background:'var(--panel)',borderBottom:'1px solid var(--border)'}}>
            {practiceStatus === 'waiting' ? (
              <span className="text-xs font-semibold" style={{color:'var(--ink)',opacity:.85}}>
                {blockKind === 'release' ? 'Let go of' : 'Waiting for'}: {targetNoteNames.join(' + ')}
              </span>
            ) : (
              <span className="text-xs font-medium" style={{color:'var(--ink)',opacity:.85}}>Playing</span>
            )}
          </div>
        )}

        {/* ── Settings panel ──────────────────────────────────────────────── */}
        {showSettings && (
          <div className="px-4 sm:px-6 py-4 shrink-0" style={{borderBottom:'1px solid var(--border)',background:'oklch(0.12 0.025 270 / 0.8)'}}>
            <div className="max-w-2xl mx-auto grid grid-cols-2 sm:grid-cols-3 gap-4">
              <div>
                <label className="text-[10px] uppercase tracking-wider font-medium mb-1.5 block" style={{color:'var(--sub)'}}>
                  Speed: {Math.round(playbackSpeed * 100)}%
                </label>
                <input type="range" min="0.25" max="2" step="0.05" value={playbackSpeed}
                  onChange={(e) => setPlaybackSpeed(parseFloat(e.target.value))}
                  className="w-full"
                  style={{ accentColor: 'var(--accent)' }}
                />
              </div>
              <div>
                <label className="text-[10px] uppercase tracking-wider font-medium mb-1.5 block" style={{color:'var(--sub)'}}>Left Hand</label>
                {isMobile
                  ? <ColorSwatches value={leftColor} onChange={setLeftColor} />
                  : <input type="color" value={leftColor} onChange={(e) => setLeftColor(e.target.value)}
                      className="w-full h-8 rounded bg-transparent cursor-pointer" style={{border:'1px solid var(--border)'}}
                    />
                }
              </div>
              <div>
                <label className="text-[10px] uppercase tracking-wider font-medium mb-1.5 block" style={{color:'var(--sub)'}}>Right Hand</label>
                {isMobile
                  ? <ColorSwatches value={rightColor} onChange={setRightColor} />
                  : <input type="color" value={rightColor} onChange={(e) => setRightColor(e.target.value)}
                      className="w-full h-8 rounded bg-transparent cursor-pointer" style={{border:'1px solid var(--border)'}}
                    />
                }
              </div>
            </div>

            {/* Note names and key labels */}
            <div className="max-w-2xl mx-auto mt-4 pt-4 grid sm:grid-cols-2 gap-4" style={{borderTop:'1px solid var(--border)'}}>
              <div className="flex flex-col gap-2">
                <label className="text-[10px] uppercase tracking-wider font-medium block" style={{color:'var(--sub)'}}>Note Names</label>
                <Toggle label="Show Note Names" on={showNoteNames} onChange={setShowNoteNames} />
                {showNoteNames && (
                  <Segmented label="Where to show note names" value={namePlace} onChange={setNamePlace}
                    options={[['keyboard', 'Notes on keyboard'], ['falling', 'Notes on falling notes'], ['both', 'Both']]} />
                )}
                {namesOnKeyboard && (
                  <Segmented label="Which keys get names" value={keyNameScope} onChange={setKeyNameScope}
                    options={[['used', 'Only keys in use', 'Keys a note is on, keys you hold, and the key practice is waiting for'], ['all', 'Every key']]} />
                )}
              </div>
              <div className="flex flex-col gap-2">
                <label className="text-[10px] uppercase tracking-wider font-medium block" style={{color:'var(--sub)'}}>Key Labels</label>
                <Segmented label="Key labels" value={keyLabels} onChange={setKeyLabels} disabled={namesOnKeyboard}
                  options={[['all', "All C's"], ['c3', 'C3 only', 'Middle C'], ['none', 'None']]} />
                {namesOnKeyboard && (
                  <p className="text-[11px]" style={{color:'var(--sub)'}}>Off while note names are on the keyboard.</p>
                )}
              </div>
            </div>

            {/* Practice mode MIDI device selector */}
            {practiceMode && midiDevices.length > 1 && (
              <div className="max-w-2xl mx-auto mt-4 pt-4" style={{borderTop:'1px solid var(--border)'}}>
                <label className="text-[10px] uppercase tracking-wider font-medium mb-1.5 block" style={{color:'var(--sub)'}}>
                  Practice Input Device
                </label>
                <select
                  value={selectedDeviceId ?? ''}
                  onChange={(e) => setSelectedDeviceId(e.target.value)}
                  className="text-xs rounded-lg px-3 py-2 cursor-pointer"
                  style={{background:'var(--bg)',border:'1px solid var(--border)',color:'var(--ink)'}}
                >
                  {midiDevices.map(d => (
                    <option key={d.id} value={d.id}>{d.name}</option>
                  ))}
                </select>
              </div>
            )}
            {practiceMode && midiDevices.length === 0 && (
              <div className="max-w-2xl mx-auto mt-4 pt-4" style={{borderTop:'1px solid var(--border)'}}>
                <p className="text-xs" style={{color:'var(--sub)'}}>No MIDI devices detected. Connect a MIDI keyboard to use Practice Mode.</p>
              </div>
            )}
          </div>
        )}

        {/* ── Main content ────────────────────────────────────────────────── */}
        {!musicXml ? (
          <div className="flex-1 flex flex-col items-center justify-center px-4">
            <h2 className="text-3xl sm:text-4xl font-bold mb-3" style={{color:'var(--ink)'}}>Visualizer</h2>
            <p className="text-sm mb-8 text-center" style={{color:'var(--sub)'}}>
              Watch notes fall onto a piano keyboard. Upload a MusicXML file to get started.
            </p>
            <div className="flex flex-col sm:flex-row gap-3 sm:gap-4">
              <button onClick={handleUploadClick}
                className="px-8 py-3 rounded-lg font-bold text-base cursor-pointer"
                style={{background:'var(--accent)',color:'#000',boxShadow:'0 8px 24px rgba(0,255,200,0.25)'}}>
                Upload MIDI / MusicXML
              </button>
              <button onClick={() => setShowDemoModal(true)}
                className="px-8 py-3 rounded-lg font-bold text-base cursor-pointer"
                style={{border:'1.5px solid var(--accent)',color:'var(--accent)'}}>
                Try a Demo Piece
              </button>
            </div>
          </div>
        ) : (
          <div className="flex-1 relative min-h-0">
            <canvas ref={canvasRef} className="w-full h-full block" />
            {timeline.length === 0 && (
              <div className="absolute inset-0 flex items-center justify-center" style={{color:'var(--sub)'}}>
                No notes found in this file.
              </div>
            )}
            {practiceWaiting && (
              <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
                <div className="rounded-2xl px-8 py-6 text-center backdrop-blur-sm" style={{background:'rgba(0,0,0,0.7)',border:'1px solid var(--border)'}}>
                  <div className="text-4xl mb-3">🎹</div>
                  <p className="font-bold text-lg" style={{color:'var(--ink)'}}>Play any key to begin</p>
                  <p className="text-sm mt-1" style={{color:'var(--sub)'}}>Practice mode is ready</p>
                </div>
              </div>
            )}
            {/* Mobile practice toggle overlay */}
            {timeline.length > 0 && !isMobile && (
              <button
                onClick={handlePracticeToggle}
                className="sm:hidden absolute top-3 right-3 flex items-center gap-1.5 px-3 h-8 rounded-lg text-xs font-bold transition-all cursor-pointer"
                style={practiceMode
                  ? {background:'var(--accent)',color:'#000'}
                  : {border:'1px solid var(--border)',color:'var(--sub)',background:'rgba(0,0,0,0.6)',backdropFilter:'blur(8px)'}}
              >
                {practiceMode ? 'Practice' : 'Watch'}
              </button>
            )}
          </div>
        )}
      </main>

      {/* Hidden file input */}
      <input ref={fileInputRef} type="file" accept={isMobile ? undefined : '.xml,.musicxml,.mxl,.mid,.midi'} onChange={handleFileChange} className="hidden" />

      {/* Demo picker modal */}
      {showDemoModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm px-4"
          onClick={(e) => { if (e.target === e.currentTarget) setShowDemoModal(false) }}>
          <div className="rounded-2xl w-full max-w-lg p-5 sm:p-6" style={{ background: 'var(--panel)', border: '1px solid var(--border)', backdropFilter: 'blur(20px)', WebkitBackdropFilter: 'blur(20px)' }}>
            <div className="flex items-center justify-between mb-5 sm:mb-6">
              <h2 className="text-lg sm:text-xl font-bold" style={{color:'var(--ink)'}}>Choose a Demo Piece</h2>
              <button onClick={() => setShowDemoModal(false)} className="hover:text-white transition-colors cursor-pointer" style={{color:'var(--sub)'}} aria-label="Close">
                <svg width="20" height="20" viewBox="0 0 20 20" fill="none"><path d="M15 5L5 15M5 5l10 10" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/></svg>
              </button>
            </div>
            <div className="flex flex-col gap-3">
              {DEMO_PIECES.map((piece) => (
                <button key={piece.id} onClick={() => handleSelectDemo(piece)}
                  className="flex items-center justify-between p-4 rounded-xl transition-all cursor-pointer text-left"
                  style={{border:'1px solid var(--border)'}}>
                  <div className="min-w-0 mr-3">
                    <div className="font-semibold truncate" style={{color:'var(--ink)'}}>{piece.title}</div>
                    <div className="text-sm mt-0.5" style={{color:'var(--sub)'}}>{piece.composer}</div>
                  </div>
                  <span className="text-xs font-medium px-2.5 py-1 rounded-full whitespace-nowrap shrink-0" style={{background:'rgba(0,255,200,0.1)',color:'var(--ink)',border:'1px solid var(--border)'}}>{piece.difficulty}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

    </div>
  )
}
