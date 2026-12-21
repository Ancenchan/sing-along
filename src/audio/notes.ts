/** 音名工具与「逐帧 midi 曲线 → 音符块」切分（移植自 analysis 的 note_extractor）。 */

export const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']
const BLACK_KEYS = new Set([1, 3, 6, 8, 10])

export interface NoteBlock {
  midi: number
  note: string
  start: number
  end: number
  duration: number
  cents: number
  hz: number
}

export interface AnalysisResult {
  /** 每帧时间（秒） */
  times: number[]
  /** 每帧 midi（浮点），静音为 null */
  midi: (number | null)[]
  notes: NoteBlock[]
  /** 按时长加权的平均音（midi，浮点） */
  meanMidi: number | null
  lowestMidi: number | null
  highestMidi: number | null
  duration: number
  frameDt: number
}

export function midiToNoteName(midi: number): string {
  const m = Math.round(midi)
  return `${NOTE_NAMES[((m % 12) + 12) % 12]}${Math.floor(m / 12) - 1}`
}

export function midiToFrequency(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12)
}

export function isBlackKey(midi: number): boolean {
  return BLACK_KEYS.has(((Math.round(midi) % 12) + 12) % 12)
}

// 切分参数（秒 / 半音）
const MEDIAN_FRAMES = 5
const CHANGE_HOLD_SECONDS = 0.08
const MIN_NOTE_SECONDS = 0.12
const SAME_NOTE_GAP_SECONDS = 0.04
const HYSTERESIS_SEMITONES = 0.65

/** 中值滤波，压掉零星八度野点 */
function medianFilter(values: number[], size: number): number[] {
  const half = Math.floor(size / 2)
  const out = new Array<number>(values.length)
  for (let i = 0; i < values.length; i++) {
    const lo = Math.max(0, i - half)
    const hi = Math.min(values.length, i + half + 1)
    const seg = values.slice(lo, hi).sort((a, b) => a - b)
    out[i] = seg[Math.floor(seg.length / 2)]
  }
  return out
}

/** 把连续音高曲线切成稳定的音符块。 */
export function extractNotes(
  times: number[],
  midi: (number | null)[],
  frameDt: number,
): NoteBlock[] {
  const n = Math.min(times.length, midi.length)
  if (n < 2 || frameDt <= 0) return []

  const hold = Math.max(1, Math.ceil(CHANGE_HOLD_SECONDS / frameDt - 1e-7))
  const minLen = Math.max(1, Math.ceil(MIN_NOTE_SECONDS / frameDt - 1e-7))
  const minGap = Math.max(1, Math.ceil(SAME_NOTE_GAP_SECONDS / frameDt - 1e-7))

  type Region = [number, number, number] // start, end(exclusive), midi
  const regions: Region[] = []

  // 按静音断点分段
  let a = 0
  while (a < n) {
    if (midi[a] == null || !isFinite(midi[a] as number)) {
      a++
      continue
    }
    let b = a
    while (b < n && midi[b] != null && isFinite(midi[b] as number)) b++
    if (b - a >= 1) {
      const values = medianFilter(midi.slice(a, b) as number[], MEDIAN_FRAMES)
      let current = Math.round(values[0])
      let start = a
      let pending: number | null = null
      let count = 0
      for (let local = 0; local < values.length; local++) {
        const i = a + local
        const value = values[local]
        const target = Math.round(value)
        if (target !== current && Math.abs(value - current) > HYSTERESIS_SEMITONES) {
          if (target === pending) count++
          else { pending = target; count = 1 }
          if (count >= hold) {
            const boundary = i - count + 1
            if (boundary - start >= minLen) regions.push([start, boundary, current])
            start = boundary
            current = target
            pending = null
            count = 0
          }
        } else {
          pending = null
          count = 0
        }
      }
      if (b - start >= 1) regions.push([start, b, current])
    }
    a = b
  }

  // 合并被极短间隙隔开的同名音
  const merged: Region[] = []
  for (const r of regions) {
    if (merged.length && r[2] === merged[merged.length - 1][2] && r[0] - merged[merged.length - 1][1] <= minGap) {
      merged[merged.length - 1][1] = r[1]
    } else {
      merged.push([...r] as Region)
    }
  }

  const notes: NoteBlock[] = []
  for (const [start, end, key] of merged) {
    if (end - start < minLen) continue
    const seg = (midi.slice(start, end) as (number | null)[])
      .filter((v): v is number => v != null && isFinite(v))
      .sort((x, y) => x - y)
    if (!seg.length) continue
    const center = seg[Math.floor(seg.length / 2)]
    const startS = times[start]
    const endS = times[Math.min(end - 1, n - 1)] + frameDt
    notes.push({
      midi: key,
      note: midiToNoteName(key),
      start: Math.round(startS * 100) / 100,
      end: Math.round(endS * 100) / 100,
      duration: Math.round((endS - startS) * 100) / 100,
      cents: Math.round((center - key) * 1000) / 10,
      hz: Math.round(midiToFrequency(center) * 10) / 10,
    })
  }
  return notes
}

/** 汇总：平均音（按音符时长加权）、音域、整段时长 */
export function summarize(times: number[], midi: (number | null)[], notes: NoteBlock[], duration: number, frameDt: number): AnalysisResult {
  let weightSum = 0
  let weighted = 0
  for (const note of notes) {
    weighted += note.midi * note.duration
    weightSum += note.duration
  }
  const valid = midi.filter((v): v is number => v != null && isFinite(v))
  // 用 P5–P95 作为音域，避免个别野点拉爆刻度
  const sorted = [...valid].sort((a, b) => a - b)
  const p = (q: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] : null)
  return {
    times,
    midi,
    notes,
    meanMidi: weightSum > 0 ? weighted / weightSum : null,
    lowestMidi: p(0.05),
    highestMidi: p(0.95),
    duration,
    frameDt,
  }
}

/** 音符表导出 CSV（UTF-8 BOM，Excel 直开不乱码） */
export function notesToCsv(notes: NoteBlock[]): string {
  const rows = ['序号,音名,MIDI,频率Hz,音分偏差,开始秒,结束秒,时长秒']
  notes.forEach((n, i) => {
    rows.push([i + 1, n.note, n.midi, n.hz, n.cents, n.start, n.end, n.duration].join(','))
  })
  return '\ufeff' + rows.join('\n') + '\n'
}
