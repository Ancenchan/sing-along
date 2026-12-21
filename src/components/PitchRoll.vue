<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { isBlackKey, midiToNoteName, type AnalysisResult } from '../audio/notes'
import type { FollowPoint } from '../composables/useFollowSing'

const props = defineProps<{
  result: AnalysisResult | null
  followPoints: FollowPoint[]
  followVersion: number
  playhead: number
  zoom: number
}>()

const wrap = ref<HTMLDivElement | null>(null)
const canvas = ref<HTMLCanvasElement | null>(null)
const cssWidth = ref(600)
const CSS_HEIGHT = 320
const PAD = { left: 44, right: 10, top: 10, bottom: 24 }

const ACCENT = '#ef5f97'
const FOLLOW = '#22d3ee'
const MEAN = '#f5b942'
const GRID = 'rgba(120, 110, 130, 0.16)'
const BLACK_ROW = 'rgba(120, 110, 130, 0.07)'
const LABEL = '#8b8494'

let observer: ResizeObserver | null = null

function measure() {
  if (wrap.value) cssWidth.value = Math.max(320, wrap.value.clientWidth)
  draw()
}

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
  if (!el) return
  const dpr = window.devicePixelRatio || 1
  const W = cssWidth.value * props.zoom
  const H = CSS_HEIGHT
  el.style.width = `${W}px`
  el.style.height = `${H}px`
  if (el.width !== Math.round(W * dpr) || el.height !== Math.round(H * dpr)) {
    el.width = Math.round(W * dpr)
    el.height = Math.round(H * dpr)
  }
  const ctx = el.getContext('2d')
  if (!ctx) return
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, W, H)

  const plotW = W - PAD.left - PAD.right
  const plotH = H - PAD.top - PAD.bottom
  const r = props.result

  // 空态
  if (!r) {
    ctx.fillStyle = 'rgba(255,255,255,0.55)'
    ctx.fillRect(0, 0, W, H)
    ctx.fillStyle = LABEL
    ctx.font = '13px system-ui, sans-serif'
    ctx.textAlign = 'center'
    ctx.fillText('上传音乐或粘贴 B 站链接后，这里会显示识别出的 MIDI 音高块', W / 2, H / 2)
    return
  }

  const duration = Math.max(r.duration, 0.001)
  const loMidi = Math.floor(Math.min(r.lowestMidi ?? 48, 48) - 3)
  const hiMidi = Math.ceil(Math.max(r.highestMidi ?? 84, 72) + 3)
  const span = Math.max(hiMidi - loMidi, 12)
  const x = (t: number) => PAD.left + (t / duration) * plotW
  const y = (m: number) => PAD.top + ((hiMidi - m) / span) * plotH
  const rowH = plotH / span

  // 背景与音高行（黑白键条纹）
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(PAD.left, PAD.top, plotW, plotH)
  for (let m = loMidi; m <= hiMidi; m++) {
    if (isBlackKey(m)) {
      ctx.fillStyle = BLACK_ROW
      ctx.fillRect(PAD.left, y(m) - rowH / 2, plotW, rowH)
    }
  }
  ctx.strokeStyle = GRID
  ctx.lineWidth = 1
  ctx.font = '10px system-ui, sans-serif'
  ctx.textBaseline = 'middle'
  for (let m = loMidi; m <= hiMidi; m++) {
    const yy = Math.round(y(m)) + 0.5
    const isC = ((m % 12) + 12) % 12 === 0
    ctx.strokeStyle = isC ? 'rgba(120,110,130,0.32)' : GRID
    ctx.beginPath()
    ctx.moveTo(PAD.left, yy)
    ctx.lineTo(W - PAD.right, yy)
    ctx.stroke()
    if (isC) {
      ctx.fillStyle = LABEL
      ctx.textAlign = 'right'
      ctx.fillText(midiToNoteName(m), PAD.left - 6, yy)
    }
  }

  // 时间轴刻度
  const step = duration > 240 ? 60 : duration > 120 ? 30 : duration > 60 ? 15 : 5
  ctx.textAlign = 'center'
  ctx.textBaseline = 'top'
  ctx.fillStyle = LABEL
  for (let t = 0; t <= duration; t += step) {
    const xx = x(t)
    ctx.strokeStyle = GRID
    ctx.beginPath()
    ctx.moveTo(xx, PAD.top)
    ctx.lineTo(xx, PAD.top + plotH)
    ctx.stroke()
    const mm = Math.floor(t / 60)
    const ss = Math.floor(t % 60)
    ctx.fillText(`${mm}:${String(ss).padStart(2, '0')}`, xx, PAD.top + plotH + 5)
  }

  // MIDI 音高块
  for (const n of r.notes) {
    const x0 = x(n.start)
    const x1 = x(n.end)
    const yy = y(n.midi)
    const w = Math.max(2, x1 - x0)
    const h = Math.max(4, Math.min(rowH * 0.8, 18))
    ctx.fillStyle = 'rgba(239, 95, 151, 0.72)'
    ctx.strokeStyle = ACCENT
    ctx.lineWidth = 1
    roundRect(ctx, x0, yy - h / 2, w, h, 3)
    ctx.fill()
    ctx.stroke()
    if (w > 26) {
      ctx.fillStyle = '#fff'
      ctx.font = 'bold 9px system-ui, sans-serif'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(n.note, x0 + w / 2, yy)
    }
  }

  // 平均音标注线
  if (r.meanMidi != null) {
    const yy = y(r.meanMidi)
    ctx.save()
    ctx.setLineDash([6, 4])
    ctx.strokeStyle = MEAN
    ctx.lineWidth = 1.5
    ctx.beginPath()
    ctx.moveTo(PAD.left, yy)
    ctx.lineTo(W - PAD.right, yy)
    ctx.stroke()
    ctx.restore()
    ctx.fillStyle = MEAN
    ctx.font = 'bold 11px system-ui, sans-serif'
    ctx.textAlign = 'right'
    ctx.textBaseline = 'bottom'
    ctx.fillText(`平均音 ${midiToNoteName(r.meanMidi)}`, W - PAD.right - 4, yy - 3)
  }

  // 跟唱曲线（按时间对齐叠加）
  const pts = props.followPoints
  if (pts?.length) {
    ctx.save()
    ctx.beginPath()
    ctx.rect(PAD.left, PAD.top, plotW, plotH)
    ctx.clip()
    ctx.strokeStyle = FOLLOW
    ctx.lineWidth = 2.2
    ctx.lineJoin = 'round'
    ctx.globalAlpha = 0.9
    ctx.beginPath()
    let drawing = false
    for (const p of pts) {
      if (p.t < 0 || p.t > duration || p.midi == null || !isFinite(p.midi)) {
        drawing = false
        continue
      }
      const px = x(p.t)
      const py = y(p.midi)
      if (!drawing) { ctx.moveTo(px, py); drawing = true }
      else ctx.lineTo(px, py)
    }
    ctx.stroke()
    ctx.restore()
  }

  // 播放头
  if (props.playhead > 0) {
    const px = x(Math.min(props.playhead, duration))
    ctx.strokeStyle = 'rgba(34, 211, 238, 0.9)'
    ctx.lineWidth = 1.5
    ctx.beginPath()
    ctx.moveTo(px, PAD.top)
    ctx.lineTo(px, PAD.top + plotH)
    ctx.stroke()
    ctx.fillStyle = FOLLOW
    ctx.beginPath()
    ctx.moveTo(px - 4, PAD.top)
    ctx.lineTo(px + 4, PAD.top)
    ctx.lineTo(px, PAD.top + 6)
    ctx.closePath()
    ctx.fill()
  }
}

watch(() => [props.result, props.followVersion, props.playhead, props.zoom], draw)
onMounted(() => {
  measure()
  observer = new ResizeObserver(measure)
  if (wrap.value) observer.observe(wrap.value)
})
onBeforeUnmount(() => observer?.disconnect())
</script>

<template>
  <div ref="wrap" class="roll-scroll">
    <canvas ref="canvas" class="roll-canvas" aria-label="MIDI 音高块与跟唱曲线对比图" />
  </div>
</template>
