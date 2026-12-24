/** 实时麦克风测音高（移植自 sing），采样时间可对齐到歌曲播放进度。 */
import { computed, onUnmounted, ref } from 'vue'
import { detectPitch } from '../audio/pitchDetector'
import { getSharedContext } from '../audio/tonePlayer'

export interface PitchSample {
  time: number
  midi: number | null
}

export type SessionState = 'idle' | 'requesting' | 'recording' | 'stopped' | 'error'

interface AudioSource {
  sampleRate: number
  fill(target: Float32Array, nowSeconds: number): void
  close(): void | Promise<void>
  exportWav(): Blob | null
}

function encodeWav(chunks: Float32Array[], sampleRate: number): Blob {
  const totalSamples = chunks.reduce((n, c) => n + c.length, 0)
  const dataBytes = totalSamples * 2
  const buffer = new ArrayBuffer(44 + dataBytes)
  const view = new DataView(buffer)
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i))
  }
  writeStr(0, 'RIFF')
  view.setUint32(4, 36 + dataBytes, true)
  writeStr(8, 'WAVE')
  writeStr(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeStr(36, 'data')
  view.setUint32(40, dataBytes, true)
  let offset = 44
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i++) {
      const s = Math.max(-1, Math.min(1, chunk[i]))
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true)
      offset += 2
    }
  }
  return new Blob([buffer], { type: 'audio/wav' })
}

const BUFFER_SIZE = 2048
const DETECT_INTERVAL_MS = 33
const MAX_INVALID_FRAMES = 9
const WINDOW_SECONDS = 15
const MAX_SAMPLES = 1200

async function createMicSource(): Promise<AudioSource> {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('UNSUPPORTED')
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: false, noiseSuppression: false },
  })
  // 与钢琴标准音共用 AudioContext，避免移动端音频会话切换导致音量变小
  const ctx = getSharedContext()
  // 不要 await resume：iOS 上权限弹窗后用户手势已失效，resume() 可能长期挂起
  if (ctx.state === 'suspended') void ctx.resume().catch(() => {})
  const analyser = ctx.createAnalyser()
  analyser.fftSize = BUFFER_SIZE
  const micInput = ctx.createMediaStreamSource(stream)
  micInput.connect(analyser)

  const recorder = ctx.createScriptProcessor(BUFFER_SIZE, 1, 1)
  const recordedChunks: Float32Array[] = []
  recorder.onaudioprocess = (e) => {
    recordedChunks.push(new Float32Array(e.inputBuffer.getChannelData(0)))
  }
  micInput.connect(recorder)
  const silentSink = ctx.createGain()
  silentSink.gain.value = 0
  // iOS 上未连到 destination 的 AnalyserNode 分支可能不渲染，导致取到全 0；
  // 经零增益汇点接入既保证音频图被驱动，又不会把麦克风声音送回扬声器。
  analyser.connect(silentSink)
  recorder.connect(silentSink)
  silentSink.connect(ctx.destination)

  return {
    sampleRate: ctx.sampleRate,
    fill(target) { analyser.getFloatTimeDomainData(target) },
    close() {
      micInput.disconnect()
      analyser.disconnect()
      recorder.disconnect()
      silentSink.disconnect()
      recorder.onaudioprocess = null
      stream.getTracks().forEach((t) => t.stop())
    },
    exportWav() {
      if (recordedChunks.length === 0) return null
      return encodeWav(recordedChunks, ctx.sampleRate)
    },
  }
}

export function usePitchSession() {
  const state = ref<SessionState>('idle')
  const errorMessage = ref('')
  const currentMidi = ref<number | null>(null)
  const durationSec = ref(0)
  const minMidi = ref<number | null>(null)
  const maxMidi = ref<number | null>(null)
  const wavBlob = ref<Blob | null>(null)
  const wavVersion = ref(0)
  const samples: PitchSample[] = []
  const sampleVersion = ref(0)

  let source: AudioSource | null = null
  let buffer = new Float32Array(BUFFER_SIZE)
  let rafId = 0
  let startTimestamp = 0
  let lastDetect = 0
  let invalidFrames = 0
  let recentMidis: number[] = []
  // 有歌曲并跟唱时，采样时间用原曲播放进度；否则用录音时长
  let timeProvider: (() => number) | null = null

  const isRecording = computed(() => state.value === 'recording')
  const statusText = computed(() => {
    switch (state.value) {
      case 'requesting': return '正在请求麦克风权限…'
      case 'recording': return '录音中'
      case 'stopped': return '录音完成'
      case 'error': return '出错了'
      default: return '点击按钮开始录音'
    }
  })

  function setTimeProvider(fn: (() => number) | null) {
    timeProvider = fn
  }

  function pushSample(sample: PitchSample) {
    samples.push(sample)
    if (samples.length > MAX_SAMPLES) {
      const cutoff = sample.time - (WINDOW_SECONDS + 5)
      const idx = samples.findIndex((p) => p.time >= cutoff)
      if (idx > 0) samples.splice(0, idx)
    }
    sampleVersion.value++
  }

  function tick(now: number) {
    if (state.value !== 'recording' || !source) return
    rafId = requestAnimationFrame(tick)
    const elapsed = (now - startTimestamp) / 1000
    durationSec.value = elapsed
    if (now - lastDetect < DETECT_INTERVAL_MS) return
    lastDetect = now
    const sampleTime = timeProvider ? timeProvider() : elapsed

    source.fill(buffer, elapsed)
    const result = detectPitch(buffer, source.sampleRate)
    if (result) {
      invalidFrames = 0
      recentMidis.push(result.midi)
      if (recentMidis.length > 3) recentMidis.shift()
      const sorted = [...recentMidis].sort((a, b) => a - b)
      const midi = sorted[Math.floor(sorted.length / 2)]
      currentMidi.value = midi
      if (minMidi.value === null || midi < minMidi.value) minMidi.value = midi
      if (maxMidi.value === null || midi > maxMidi.value) maxMidi.value = midi
      pushSample({ time: sampleTime, midi })
    } else {
      invalidFrames++
      if (invalidFrames >= MAX_INVALID_FRAMES) {
        currentMidi.value = null
        recentMidis = []
        pushSample({ time: sampleTime, midi: null })
      }
    }
  }

  async function start() {
    if (state.value === 'requesting' || state.value === 'recording') return
    releaseSource()
    clearData()
    errorMessage.value = ''
    // iOS 必须在用户点击的同步手势内解锁 AudioContext；await getUserMedia 之后手势已失效
    const ctx = getSharedContext()
    if (ctx.state === 'suspended') void ctx.resume().catch(() => {})
    state.value = 'requesting'
    try {
      source = await createMicSource()
    } catch (err) {
      state.value = 'error'
      const name = err instanceof DOMException ? err.name : ''
      if (name === 'NotAllowedError') errorMessage.value = '麦克风权限被拒绝，请在浏览器地址栏允许麦克风后重试'
      else if (name === 'NotFoundError') errorMessage.value = '未检测到麦克风设备'
      else errorMessage.value = '无法访问麦克风，请通过 HTTPS 打开页面'
      return
    }
    startTimestamp = performance.now()
    lastDetect = 0
    invalidFrames = 0
    recentMidis = []
    state.value = 'recording'
    rafId = requestAnimationFrame(tick)
  }

  function stop() {
    if (state.value !== 'recording') return
    wavBlob.value = source?.exportWav() ?? null
    wavVersion.value++
    releaseSource()
    currentMidi.value = null
    state.value = 'stopped'
  }

  function downloadWav() {
    const blob = wavBlob.value
    if (!blob) return
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    const ts = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15).replace('T', '-')
    a.download = `sing-${ts}.wav`
    document.body.appendChild(a)
    a.click()
    a.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  function reset() {
    releaseSource()
    clearData()
    errorMessage.value = ''
    state.value = 'idle'
  }

  function toggle() {
    if (state.value === 'recording') stop()
    else void start()
  }

  function releaseSource() {
    cancelAnimationFrame(rafId)
    if (source) {
      void source.close()
      source = null
    }
  }

  function clearData() {
    samples.length = 0
    sampleVersion.value++
    durationSec.value = 0
    minMidi.value = null
    maxMidi.value = null
    currentMidi.value = null
    wavBlob.value = null
    wavVersion.value++
  }

  onUnmounted(reset)

  return {
    state, errorMessage, currentMidi, durationSec, minMidi, maxMidi,
    samples, sampleVersion, wavBlob, wavVersion, isRecording, statusText,
    setTimeProvider, start, stop, reset, toggle, downloadWav,
  }
}
