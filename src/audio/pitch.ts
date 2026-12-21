/**
 * 音高检测：归一化自相关（ACF）+ 抛物线插值。
 * 与 sing 项目的 pitchDetector 同源，供离线分析（Worker）与实时跟唱共用。
 */

export const RMS_THRESHOLD = 0.006
export const CLARITY_THRESHOLD = 0.82
export const PEAK_TOLERANCE = 0.9

/** 返回基频 Hz；静音或不可靠时返回 null。 */
export function detectPitch(
  buffer: Float32Array,
  sampleRate: number,
  minFrequency = 70,
  maxFrequency = 1200,
): number | null {
  const size = buffer.length
  if (size < 128) return null

  let mean = 0
  for (let i = 0; i < size; i++) mean += buffer[i]
  mean /= size

  const signal = new Float32Array(size)
  let rms = 0
  for (let i = 0; i < size; i++) {
    const v = buffer[i] - mean
    signal[i] = v
    rms += v * v
  }
  rms = Math.sqrt(rms / size)
  if (rms < RMS_THRESHOLD) return null

  const minLag = Math.max(2, Math.floor(sampleRate / maxFrequency))
  const maxLag = Math.min(Math.ceil(sampleRate / minFrequency), size - 2)
  if (minLag >= maxLag) return null

  // 归一化自相关
  const corr = new Float32Array(maxLag + 2)
  for (let lag = minLag; lag <= maxLag; lag++) {
    let sum = 0
    let aE = 0
    let bE = 0
    const n = size - lag
    for (let i = 0; i < n; i++) {
      const a = signal[i]
      const b = signal[i + lag]
      sum += a * b
      aE += a * a
      bE += b * b
    }
    const denom = Math.sqrt(aE * bE)
    corr[lag] = denom > 0 ? sum / denom : 0
  }

  // 全局最大峰
  let globalMax = 0
  for (let lag = minLag + 1; lag < maxLag; lag++) {
    const v = corr[lag]
    if (v > corr[lag - 1] && v >= corr[lag + 1] && v > globalMax) globalMax = v
  }
  if (globalMax < CLARITY_THRESHOLD) return null

  // 取第一个足够接近全局最大、且清晰的峰（抑制高八度倍频误判）
  let chosen = -1
  for (let lag = minLag + 1; lag < maxLag; lag++) {
    const v = corr[lag]
    if (
      v > corr[lag - 1] &&
      v >= corr[lag + 1] &&
      v >= globalMax * PEAK_TOLERANCE &&
      v >= CLARITY_THRESHOLD
    ) {
      chosen = lag
      break
    }
  }
  if (chosen < 0) return null

  // 抛物线插值细化峰值位置
  const left = corr[chosen - 1]
  const center = corr[chosen]
  const right = corr[chosen + 1]
  const denom = left - 2 * center + right
  const shift = Math.abs(denom) > 1e-9 ? (0.5 * (left - right)) / denom : 0
  const frequency = sampleRate / (chosen + shift)

  if (!isFinite(frequency) || frequency < minFrequency || frequency > maxFrequency) {
    return null
  }
  return frequency
}

/** Hz → MIDI（浮点，69 = A4 = 440Hz） */
export function frequencyToMidi(frequency: number): number {
  return 69 + 12 * Math.log2(frequency / 440)
}

/** 简易抗混叠降采样（窗口平均），返回新采样率下的 Float32Array */
export function downsample(data: Float32Array, srcRate: number, dstRate: number): Float32Array {
  if (dstRate >= srcRate) return data
  const ratio = srcRate / dstRate
  const outLen = Math.floor(data.length / ratio)
  const out = new Float32Array(outLen)
  for (let i = 0; i < outLen; i++) {
    const start = Math.floor(i * ratio)
    const end = Math.min(data.length, Math.floor((i + 1) * ratio))
    let sum = 0
    for (let j = start; j < end; j++) sum += data[j]
    out[i] = end > start ? sum / (end - start) : 0
  }
  return out
}
