<script setup lang="ts">
/**
 * 主图表：纵轴是音高刻度，横轴是 15 秒滚动时间窗。
 * 有歌曲时把识别出的 MIDI 音符块画成淡色背景，实时麦克风曲线画在前景；
 * 没有歌曲时就是 sing 那样的普通音高测量图。
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { midiToNoteName, type AnalysisResult } from '../audio/notes'
import {
  SCALE_MAX_MIDI, SCALE_MIN_MIDI, SCALE_ROW_COUNT, SCALE_ROW_HEIGHT, yPixelsForMidi,
} from '../audio/scale'
import type { PitchSample } from '../composables/usePitchSession'

const props = defineProps<{
  samples: PitchSample[]
  sampleVersion: number
  durationSec: number
  recording: boolean
  result: AnalysisResult | null
  playhead: number
  hasSong: boolean
  /** 全曲概览：刚加载歌曲、还没开唱时展示整首歌的 MIDI 背景 */
  overview: boolean
}>()

const WINDOW_SECONDS = 15
const root = ref<HTMLDivElement | null>(null)
const canvas = ref<HTMLCanvasElement | null>(null)
let observer: ResizeObserver | null = null

onMounted(() => {
  if (root.value) {
    observer = new ResizeObserver(draw)
    observer.observe(root.value)
  }
  draw()
})
watch(() => [props.sampleVersion, props.result, props.playhead, props.hasSong, props.durationSec, props.overview], draw)
onBeforeUnmount(() => observer?.disconnect())

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const rr = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + rr, y)
  ctx.lineTo(x + w - rr, y)
  ctx.quadraticCurveTo(x + w, y, x + w, y + rr)
  ctx.lineTo(x + w, y + h - rr)
  ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h)
  ctx.lineTo(x + rr, y + h)
  ctx.quadraticCurveTo(x, y + h, x, y + h - rr)
  ctx.lineTo(x, y + rr)
  ctx.quadraticCurveTo(x, y, x + rr, y)
  ctx.closePath()
}

function draw() {
  const el = canvas.value
  const box = root.value
  if (!el || !box) return
  const width = box.clientWidth
  const height = box.clientHeight
  if (width === 0 || height === 0) return

  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  const pixelWidth = Math.round(width * dpr)
  const pixelHeight = Math.round(height * dpr)
  if (el.width !== pixelWidth || el.height !== pixelHeight) {
    el.width = pixelWidth
    el.height = pixelHeight
  }
  const ctx = el.getContext('2d')
  if (!ctx) return
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, width, height)

  // 时间窗：概览态铺满整首歌；测量态为 15 秒滚动窗口
  const overview = props.overview && props.result != null
  const span = overview
    ? Math.max(WINDOW_SECONDS, props.result?.duration || WINDOW_SECONDS)
    : WINDOW_SECONDS
  const anchor = props.hasSong ? props.playhead : props.durationSec
  const lookBack = props.hasSong && !overview ? WINDOW_SECONDS * 0.3 : WINDOW_SECONDS
  const start = overview ? 0 : Math.max(0, anchor - lookBack)
  const end = start + span
  const xForTime = (t: number) => ((t - start) / span) * width

  // 横网格线：每个全音行边界一条，与两侧刻度对齐
  ctx.lineWidth = 1
  ctx.strokeStyle = 'rgba(240, 100, 154, 0.1)'
  for (let i = 0; i <= SCALE_ROW_COUNT; i++) {
    const y = Math.round(i * SCALE_ROW_HEIGHT) + 0.5
    ctx.beginPath()
    ctx.moveTo(0, y)
    ctx.lineTo(width, y)
    ctx.stroke()
  }

  // 竖网格 + 秒数标签（每 5 秒）
  ctx.fillStyle = '#c9a9b6'
  ctx.font = '11px system-ui, sans-serif'
  ctx.textAlign = 'center'
  const tickStep = span > 240 ? 60 : span > 120 ? 30 : span > 60 ? 15 : 5
  const firstTick = Math.ceil(start / tickStep) * tickStep
  for (let t = firstTick; t <= end; t += tickStep) {
    const x = Math.round(xForTime(t)) + 0.5
    ctx.beginPath()
    ctx.moveTo(x, 0)
    ctx.lineTo(x, height)
    ctx.stroke()
    ctx.fillText(`${t}s`, x, 14)
  }

  // MIDI 音符块（背景层）
  const r = props.result
  if (r) {
    // 原唱逐帧音高曲线：淡色背景，让短促的音符块也能连成一条可对照的走向
    ctx.save()
    ctx.beginPath()
    ctx.rect(0, 0, width, height)
    ctx.clip()
    ctx.strokeStyle = 'rgba(239, 95, 151, 0.42)'
    ctx.lineWidth = 2
    ctx.lineJoin = 'round'
    ctx.beginPath()
    let bgDrawing = false
    const frameStep = Math.max(1, Math.floor(r.times.length / 4000))
    for (let i = 0; i < r.times.length; i += frameStep) {
      const t = r.times[i]
      const m = r.midi[i]
      if (t < start - 0.2 || t > end + 0.2) { bgDrawing = false; continue }
      if (m == null || !isFinite(m) || m < SCALE_MIN_MIDI || m > SCALE_MAX_MIDI) { bgDrawing = false; continue }
      const px = xForTime(t)
      const py = yPixelsForMidi(m)
      if (!bgDrawing) { ctx.moveTo(px, py); bgDrawing = true }
      else ctx.lineTo(px, py)
    }
    ctx.stroke()
    ctx.restore()

    const blockH = Math.max(8, SCALE_ROW_HEIGHT * 0.66)
    for (const n of r.notes) {
      if (n.end < start || n.start > end) continue
      if (n.midi < SCALE_MIN_MIDI || n.midi > SCALE_MAX_MIDI) continue
      const x0 = Math.max(-2, xForTime(n.start))
      const x1 = Math.min(width + 2, xForTime(n.end))
      const w = Math.max(overview ? 3 : 8, x1 - x0)
      const y = yPixelsForMidi(n.midi) - blockH / 2
      ctx.fillStyle = 'rgba(239, 95, 151, 0.24)'
      ctx.strokeStyle = 'rgba(217, 74, 128, 0.55)'
      ctx.lineWidth = 1
      roundRect(ctx, x0, y, w, blockH, 4)
      ctx.fill()
      ctx.stroke()
      if (w > 28) {
        ctx.fillStyle = 'rgba(150, 55, 95, 0.85)'
        ctx.font = 'bold 10px system-ui, sans-serif'
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        ctx.fillText(n.note, x0 + w / 2, y + blockH / 2)
      }
    }
    // 平均音虚线
    if (r.meanMidi != null) {
      const yy = yPixelsForMidi(r.meanMidi)
      ctx.save()
      ctx.setLineDash([6, 4])
      ctx.strokeStyle = 'rgba(245, 185, 66, 0.9)'
      ctx.lineWidth = 1.5
      ctx.beginPath()
      ctx.moveTo(0, yy)
      ctx.lineTo(width, yy)
      ctx.stroke()
      ctx.restore()
      ctx.fillStyle = '#c48b1f'
      ctx.font = 'bold 10px system-ui, sans-serif'
      ctx.textAlign = 'right'
      ctx.textBaseline = 'bottom'
      ctx.fillText(`原唱平均音 ${midiToNoteName(r.meanMidi)}`, width - 4, yy - 2)
    }
  }

  // 实时曲线（前景）：先白描边再深粉线，压在淡色 MIDI 块上也清晰
  ctx.lineJoin = 'round'
  ctx.lineCap = 'round'
  const trace = (color: string, lineWidth: number) => {
    ctx.strokeStyle = color
    ctx.lineWidth = lineWidth
    ctx.beginPath()
    let drawing = false
    for (const s of props.samples) {
      if (s.time < start || s.time > end) { drawing = false; continue }
      if (s.midi === null || s.midi < SCALE_MIN_MIDI || s.midi > SCALE_MAX_MIDI) {
        drawing = false
        continue
      }
      const x = xForTime(s.time)
      const y = yPixelsForMidi(s.midi)
      if (!drawing) { ctx.moveTo(x, y); drawing = true }
      else ctx.lineTo(x, y)
    }
    ctx.stroke()
  }
  trace('rgba(255, 255, 255, 0.85)', 5)
  trace('#d94a80', 2.4)

  // 当前检测位置圆点
  if (props.recording) {
    let last: { x: number; y: number } | null = null
    for (let i = props.samples.length - 1; i >= 0; i--) {
      const s = props.samples[i]
      if (s.midi !== null && s.time >= start && s.time <= end) {
        last = { x: xForTime(s.time), y: yPixelsForMidi(s.midi) }
        break
      }
    }
    if (last) {
      ctx.fillStyle = '#d94a80'
      ctx.beginPath()
      ctx.arc(last.x, last.y, 4, 0, Math.PI * 2)
      ctx.fill()
    }
  }

  // 播放头（有歌曲时）
  if (props.hasSong && props.playhead > 0) {
    const px = xForTime(props.playhead)
    if (px >= 0 && px <= width) {
      ctx.strokeStyle = 'rgba(34, 211, 238, 0.9)'
      ctx.lineWidth = 1.5
      ctx.beginPath()
      ctx.moveTo(px, 0)
      ctx.lineTo(px, height)
      ctx.stroke()
    }
  }
}
</script>

<template>
  <div ref="root" class="pitch-chart"><canvas ref="canvas"></canvas></div>
</template>
