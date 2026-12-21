/** 麦克风跟唱：实时音高检测，按时间基准（原曲播放进度）记录曲线点。 */
import { computed, ref } from 'vue'
import { detectPitch, frequencyToMidi } from '../audio/pitch'

export interface FollowPoint {
  t: number
  midi: number | null
}

export function useFollowSing() {
  const points = ref<FollowPoint[]>([])
  const active = ref(false)
  const error = ref('')

  let ctx: AudioContext | null = null
  let stream: MediaStream | null = null
  let analyser: AnalyserNode | null = null
  let raf = 0
  let lastSampleAt = 0
  let getTime: () => number = () => 0
  const buffer = new Float32Array(1024)

  /** 跟唱曲线的平均音（按时长近似，即取有效点中位数） */
  const meanMidi = computed<number | null>(() => {
    const valid = points.value
      .map((p) => p.midi)
      .filter((v): v is number => v != null && isFinite(v))
      .sort((a, b) => a - b)
    return valid.length ? valid[Math.floor(valid.length / 2)] : null
  })

  function cleanup() {
    active.value = false
    if (raf) cancelAnimationFrame(raf)
    raf = 0
    try { analyser?.disconnect() } catch { /* noop */ }
    stream?.getTracks().forEach((t) => t.stop())
    if (ctx && ctx.state !== 'closed') void ctx.close()
    ctx = null
    stream = null
    analyser = null
  }

  /** timeProvider 返回当前对应的原曲时间（秒），用于与 MIDI 块对齐 */
  async function start(timeProvider: () => number) {
    if (active.value) return
    error.value = ''
    if (!navigator.mediaDevices?.getUserMedia) {
      error.value = '当前浏览器不支持麦克风录音（需要 HTTPS）。'
      return
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      })
      ctx = new AudioContext()
      await ctx.resume()
      analyser = ctx.createAnalyser()
      analyser.fftSize = 1024
      ctx.createMediaStreamSource(stream).connect(analyser)
      const rate = ctx.sampleRate
      getTime = timeProvider
      points.value = []
      lastSampleAt = 0
      active.value = true

      const tick = () => {
        if (!active.value || !analyser) return
        const now = performance.now()
        if (now - lastSampleAt >= 30) {
          analyser.getFloatTimeDomainData(buffer)
          const freq = detectPitch(buffer, rate, 70, 1200)
          points.value.push({ t: getTime(), midi: freq ? frequencyToMidi(freq) : null })
          lastSampleAt = now
        }
        raf = requestAnimationFrame(tick)
      }
      raf = requestAnimationFrame(tick)
    } catch (err) {
      error.value = err instanceof Error ? `无法启动麦克风：${err.message}` : '无法启动麦克风'
      cleanup()
    }
  }

  function stop() {
    cleanup()
  }

  function clear() {
    points.value = []
  }

  return { points, active, error, meanMidi, start, stop, clear }
}
