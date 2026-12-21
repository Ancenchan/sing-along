/** 点击刻度播放标准音；并对外提供全应用共享的 AudioContext。 */
import { midiToFrequency } from './notes'

let ctx: AudioContext | null = null
let playCounter = 0
let activeTimers: number[] = []

interface PianoVoice {
  master: GainNode
  oscillators: OscillatorNode[]
}

const PARTIALS = [
  { ratio: 1, amp: 1.0, decay: 3.0 },
  { ratio: 2, amp: 0.5, decay: 2.0 },
  { ratio: 3, amp: 0.25, decay: 1.4 },
  { ratio: 4, amp: 0.15, decay: 1.0 },
  { ratio: 5, amp: 0.08, decay: 0.7 },
  { ratio: 6, amp: 0.05, decay: 0.5 },
]
const MASTER_PEAK = 0.35
const ATTACK = 0.005

/** iOS 需在用户手势内播放静音缓冲解锁；全应用复用，避免移动端音频会话切换导致音量被压低。 */
function ensureContext(): AudioContext {
  if (!ctx) {
    ctx = new AudioContext()
    const silentBuffer = ctx.createBuffer(1, 1, ctx.sampleRate)
    const unlock = ctx.createBufferSource()
    unlock.buffer = silentBuffer
    unlock.connect(ctx.destination)
    unlock.start(0)
  }
  if (ctx.state === 'suspended') void ctx.resume()
  return ctx
}

export function getSharedContext(): AudioContext {
  return ensureContext()
}

function schedulePianoNote(midi: number, startAt: number, duration: number) {
  const audioCtx = ctx!
  const baseFreq = midiToFrequency(midi)
  const master = audioCtx.createGain()
  master.gain.setValueAtTime(0.0001, startAt)
  master.gain.exponentialRampToValueAtTime(MASTER_PEAK, startAt + ATTACK)
  master.gain.exponentialRampToValueAtTime(0.0001, startAt + duration)

  const filter = audioCtx.createBiquadFilter()
  filter.type = 'lowpass'
  filter.Q.value = 0.6
  filter.frequency.setValueAtTime(7000, startAt)
  filter.frequency.exponentialRampToValueAtTime(900, startAt + duration)
  master.connect(filter)
  filter.connect(audioCtx.destination)

  const oscillators: OscillatorNode[] = []
  for (const p of PARTIALS) {
    const osc = audioCtx.createOscillator()
    const gain = audioCtx.createGain()
    osc.type = 'sine'
    osc.frequency.value = baseFreq * p.ratio
    gain.gain.setValueAtTime(0.0001, startAt)
    gain.gain.exponentialRampToValueAtTime(p.amp, startAt + ATTACK)
    gain.gain.exponentialRampToValueAtTime(0.0001, startAt + Math.max(p.decay, duration * 0.6))
    osc.connect(gain)
    gain.connect(master)
    osc.start(startAt)
    osc.stop(startAt + duration + 0.05)
    oscillators.push(osc)
  }
  const voice: PianoVoice = { master, oscillators }
  oscillators[oscillators.length - 1].onended = () => {
    activeVoices = activeVoices.filter((v) => v !== voice)
  }
  activeVoices.push(voice)
}

let activeVoices: PianoVoice[] = []

export function stopPlayback() {
  const audioCtx = ctx
  if (!audioCtx) return
  const now = audioCtx.currentTime
  for (const voice of activeVoices) {
    voice.master.gain.cancelScheduledValues(now)
    voice.master.gain.setTargetAtTime(0.0001, now, 0.008)
    for (const osc of voice.oscillators) {
      try { osc.stop(now + 0.05) } catch { /* 已停止 */ }
    }
  }
  activeVoices = []
  for (const t of activeTimers) clearTimeout(t)
  activeTimers = []
}

/** 播放指定 MIDI 的钢琴标准音（约 1.3 秒），onEnd 携带播放编号 */
export function playNote(midi: number, onEnd: (id: number) => void): number {
  const audioCtx = ensureContext()
  const id = ++playCounter
  stopPlayback()
  const baseNow = audioCtx.currentTime
  const startAt = baseNow + 0.02
  schedulePianoNote(midi, startAt, 1.3)
  activeTimers.push(window.setTimeout(() => onEnd(id), (startAt - baseNow + 1.3) * 1000))
  return id
}
