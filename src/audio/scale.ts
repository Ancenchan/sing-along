/** 音高刻度：与 sing 仓库一致的纵轴定义（E2 → C7，只标全音）。 */

export const SCALE_MIN_MIDI = 40 // E2
export const SCALE_MAX_MIDI = 96 // C7（约 2093 Hz）
export const SCALE_ROW_HEIGHT = 24

const NATURAL_PITCH_CLASSES = [0, 2, 4, 5, 7, 9, 11]

export function isNaturalMidi(midi: number): boolean {
  return NATURAL_PITCH_CLASSES.includes(((midi % 12) + 12) % 12)
}

/** 从高到低（C7 → E2）的刻度音名 */
export const SCALE_NATURAL_MIDIS: number[] = []
for (let m = SCALE_MAX_MIDI; m >= SCALE_MIN_MIDI; m--) {
  if (isNaturalMidi(m)) SCALE_NATURAL_MIDIS.push(m)
}

export const SCALE_ROW_COUNT = SCALE_NATURAL_MIDIS.length

const naturalRowIndex = new Map<number, number>()
SCALE_NATURAL_MIDIS.forEach((midi, index) => naturalRowIndex.set(midi, index))

export function midiToFrequency(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12)
}

export function frequencyToMidi(frequency: number): number {
  return 69 + 12 * Math.log2(frequency / 440)
}

/** 检测上限由刻度上限派生，避免「刻度能显示、检测却到不了」 */
export const DETECT_MAX_FREQUENCY = midiToFrequency(SCALE_MAX_MIDI + 1)

/** 连续音高 → 行位置（小数），半音在相邻全音之间插值 */
export function rowPositionForMidi(midi: number): number {
  const clamped = Math.min(SCALE_MAX_MIDI, Math.max(SCALE_MIN_MIDI, midi))
  let lower = Math.floor(clamped)
  while (lower > SCALE_MIN_MIDI && !isNaturalMidi(lower)) lower--
  const lowerIndex = naturalRowIndex.get(lower) ?? 0
  if (lower === clamped) return lowerIndex

  let upper = Math.ceil(clamped)
  while (upper < SCALE_MAX_MIDI && !isNaturalMidi(upper)) upper++
  if (upper === lower) return lowerIndex

  const fraction = (clamped - lower) / (upper - lower)
  return lowerIndex - fraction
}

/** 图表纵轴：MIDI → 行带中心 y 像素，高音在上 */
export function yPixelsForMidi(midi: number): number {
  return (rowPositionForMidi(midi) + 0.5) * SCALE_ROW_HEIGHT
}
