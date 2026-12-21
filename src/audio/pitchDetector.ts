import { DETECT_MAX_FREQUENCY, frequencyToMidi } from './scale'

export interface PitchResult {
  frequency: number
  midi: number
  clarity: number
}

const MIN_FREQUENCY = 80
const MAX_FREQUENCY = DETECT_MAX_FREQUENCY // 由刻度上限派生，当前约 2220 Hz（C7 以上一个半音）
const RMS_THRESHOLD = 0.005 // 降低音量门槛，轻声也能识别
const CLARITY_THRESHOLD = 0.8 // 降低相关度门槛，气声/假声不易断线
const PEAK_TOLERANCE = 0.9

/**
 * 归一化自相关（ACF）单音音高检测。
 * 输入时域采样与采样率，输出频率 / MIDI / 相关度；静音或不可靠时返回 null。
 */
export function detectPitch(buffer: Float32Array, sampleRate: number): PitchResult | null {
  const size = buffer.length
  if (size < 512) return null

  // 去均值，降低直流偏移
  let mean = 0
  for (let i = 0; i < size; i++) mean += buffer[i]
  mean /= size

  const signal = new Float32Array(size)
  let rms = 0
  for (let i = 0; i < size; i++) {
    signal[i] = buffer[i] - mean
    rms += signal[i] * signal[i]
  }
  rms = Math.sqrt(rms / size)
  if (rms < RMS_THRESHOLD) return null

  const minLag = Math.max(2, Math.floor(sampleRate / MAX_FREQUENCY))
  const maxLag = Math.min(Math.ceil(sampleRate / MIN_FREQUENCY), size - 2)
  if (maxLag <= minLag + 2) return null

  // 归一化相关：按两段重叠区能量归一，音量变化不影响相关度
  const correlation = new Float32Array(maxLag + 2)
  for (let lag = minLag; lag <= maxLag; lag++) {
    let sum = 0
    let energyA = 0
    let energyB = 0
    for (let i = 0; i < size - lag; i++) {
      const a = signal[i]
      const b = signal[i + lag]
      sum += a * b
      energyA += a * a
      energyB += b * b
    }
    const denom = Math.sqrt(energyA * energyB)
    correlation[lag] = denom > 0 ? sum / denom : 0
  }

  // 局部峰扫描，记录最高峰
  let globalMax = 0
  for (let lag = minLag + 1; lag < maxLag; lag++) {
    const v = correlation[lag]
    if (v > correlation[lag - 1] && v >= correlation[lag + 1] && v > globalMax) {
      globalMax = v
    }
  }
  if (globalMax < CLARITY_THRESHOLD) return null

  // 选第一个达到最高峰 90% 的峰，避免直接选倍周期峰导致低八度误判
  let chosenLag = -1
  for (let lag = minLag + 1; lag < maxLag; lag++) {
    const v = correlation[lag]
    if (
      v > correlation[lag - 1] &&
      v >= correlation[lag + 1] &&
      v >= globalMax * PEAK_TOLERANCE &&
      v >= CLARITY_THRESHOLD
    ) {
      chosenLag = lag
      break
    }
  }
  if (chosenLag < 0) return null

  // 抛物线插值，得到小数周期提高频率精度
  const left = correlation[chosenLag - 1]
  const center = correlation[chosenLag]
  const right = correlation[chosenLag + 1]
  const denom = left - 2 * center + right
  const shift = Math.abs(denom) > 1e-9 ? (0.5 * (left - right)) / denom : 0
  const refinedLag = chosenLag + shift
  if (refinedLag <= 0) return null

  const frequency = sampleRate / refinedLag
  if (frequency < MIN_FREQUENCY || frequency > MAX_FREQUENCY) return null

  return { frequency, midi: frequencyToMidi(frequency), clarity: center }
}
