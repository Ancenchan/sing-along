<script setup lang="ts">
/**
 * 主图表：纵轴是音高刻度，横轴是一条可左右拖动的连续时间轴。
 * 时间轴按固定 px/秒 铺成一条长轨道，画布用 sticky 固定在可视区，
 * 滚动时按 scrollLeft 重绘可见片段 —— 能放大到看清每一个音（类似全民 K 歌）。
 * 有歌曲时识别出的 MIDI 音符块是淡色背景，实时麦克风曲线是前景。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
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
  /** 起唱点：录音曲线从这里开始与原曲背景对齐 */
  startAt: number
}>()

const emit = defineEmits<{
  'view-change': [pps: number, follow: boolean]
  'anchor-change': [t: number]
}>()

const DEFAULT_PPS = 90
const MIN_PPS = 24
const MAX_PPS = 240
const INNER_HEIGHT = SCALE_ROW_COUNT * SCALE_ROW_HEIGHT

const scroller = ref<HTMLDivElement | null>(null)
const canvas = ref<HTMLCanvasElement | null>(null)
const pxPerSec = ref(DEFAULT_PPS)
const follow = ref(true)
const viewWidth = ref(300)
let observer: ResizeObserver | null = null
let bodyScroll: HTMLElement | null = null
let expectedLeft: number | null = null
let anchorRaf = 0
let dragMoved = false
let drag: { x: number; left: number; id: number } | null = null
const pointers = new Map<number, number>()
let pinch: { dist: number; pps: number } | null = null

/** 时间轴总长：整首歌 / 录音时长 / 播放进度取最大，尾部留一点空白 */
const totalDuration = computed(() => {
  const last = props.samples.length ? props.samples[props.samples.length - 1].time : 0
  const base = Math.max(props.result?.duration || 0, props.durationSec, props.playhead, last, 20)
  return Math.ceil(base + 4)
})
const trackWidth = computed(() => Math.round(totalDuration.value * pxPerSec.value))
const maxScroll = computed(() => Math.max(0, trackWidth.value - viewWidth.value))

function emitView() { emit('view-change', pxPerSec.value, follow.value); emitAnchor() }

/** 视野左侧 28% 处即「当前位置」，拖动/缩放/滚动时回报给上层 */
function currentAnchor(): number {
  const box = scroller.value
  if (!box) return 0
  return Math.max(0, (box.scrollLeft + viewWidth.value * 0.28) / pxPerSec.value)
}
function emitAnchor() {
  if (anchorRaf) return
  anchorRaf = requestAnimationFrame(() => {
    anchorRaf = 0
    emit('anchor-change', currentAnchor())
  })
}

onMounted(() => {
  if (scroller.value) {
    observer = new ResizeObserver(() => { measure(); draw() })
    observer.observe(scroller.value)
  }
  // 纵向音域滚动时也要重绘，让秒数标签始终贴在可视区顶部
  bodyScroll = scroller.value?.closest('.chart-body') as HTMLElement | null
  bodyScroll?.addEventListener('scroll', draw, { passive: true })
  measure()
  draw()
  emitView()
})
watch(
  () => [props.sampleVersion, props.result, props.playhead, props.hasSong, props.durationSec, props.recording, props.startAt],
  render,
)
watch([trackWidth, viewWidth], () => nextTick(draw))
// 只在「加载新歌曲」时重新定位视野；换调号只是同一首歌的背景偏移，别打断用户拖到的位置
watch(() => props.result, (r, old) => {
  if (!r || old != null) return
  follow.value = true
  emitView()
  nextTick(() => {
    measure()
    // 落在第一段「成串的音符」附近，避免打开后是一片空白
    const notes = r.notes
    let first = notes.length ? notes[0].start : 0
    for (let i = 0; i < notes.length - 1; i++) {
      if (notes[i + 1].start - notes[i].start < 3) { first = notes[i].start; break }
    }
    applyScroll(Math.max(0, first * pxPerSec.value - viewWidth.value * 0.28))
    emitAnchor()
    draw()
  })
})
onBeforeUnmount(() => {
  observer?.disconnect()
  bodyScroll?.removeEventListener('scroll', draw)
  if (anchorRaf) cancelAnimationFrame(anchorRaf)
})

function measure() {
  if (scroller.value) viewWidth.value = scroller.value.clientWidth
}

/** byUser = 用户主动拖动/滚动：自动关掉跟随，否则一松手就被拉回去 */
function applyScroll(v: number, byUser = false) {
  const box = scroller.value
  if (!box) return
  const target = Math.max(0, Math.min(maxScroll.value, v))
  expectedLeft = target
  if (Math.abs(box.scrollLeft - target) >= 0.5) box.scrollLeft = target
  if (byUser && follow.value) { follow.value = false; emitView() }
  draw()
}

function onScroll() {
  // 触屏原生惯性滚动：滚动位置偏离程序设定值时才视为用户主动拖动
  const box = scroller.value
  const byUser = drag === null && (expectedLeft === null
    || (box != null && Math.abs(box.scrollLeft - expectedLeft) > 1))
  if (byUser && follow.value) {
    follow.value = false
    emitView()
  }
  emitAnchor()
  draw()
}

/** 像 K 歌一样，播放头停在视野左侧约 28% 处，音块从右往左滑过来 */
function maybeFollow() {
  if (!follow.value) return
  const anchor = props.hasSong ? props.playhead : props.durationSec
  const active = props.recording || (props.hasSong && props.playhead > 0)
  if (!active) return
  applyScroll(anchor * pxPerSec.value - viewWidth.value * 0.28)
}

function render() { maybeFollow(); draw() }

/** 以视野中某点为锚缩放，避免一放大就找不到刚才看的音 */
function setScale(next: number, focusRatio = 0.5) {
  const box = scroller.value
  if (!box) return
  const pps = Math.max(MIN_PPS, Math.min(MAX_PPS, next))
  if (Math.abs(pps - pxPerSec.value) < 0.5) return
  const centerTime = (box.scrollLeft + focusRatio * viewWidth.value) / pxPerSec.value
  pxPerSec.value = pps
  emitView()
  nextTick(() => {
    measure()
    applyScroll(centerTime * pps - focusRatio * viewWidth.value)
    emitAnchor()
    draw()
  })
}
function zoomIn() { setScale(pxPerSec.value * 1.4) }
function zoomOut() { setScale(pxPerSec.value / 1.4) }
function resetView() {
  pxPerSec.value = DEFAULT_PPS
  follow.value = true
  emitView()
  nextTick(() => { applyScroll(0); draw() })
}
function toggleFollow() {
  follow.value = !follow.value
  emitView()
  if (follow.value) render()
}
/** 把某个时间点放到游标（视野左侧 28%）处 */
function scrollToTime(t: number) {
  applyScroll(t * pxPerSec.value - viewWidth.value * 0.28)
  emitAnchor()
  draw()
}
defineExpose({ zoomIn, zoomOut, resetView, toggleFollow, scrollToTime })

function onWheel(e: WheelEvent) {
  if (!(e.ctrlKey || e.metaKey)) return
  e.preventDefault()
  const box = scroller.value
  if (!box) return
  const ratio = Math.max(0, Math.min(1, (e.clientX - box.getBoundingClientRect().left) / viewWidth.value))
  setScale(pxPerSec.value * (e.deltaY < 0 ? 1.15 : 1 / 1.15), ratio)
}

/** 鼠标按住左右拖；触屏交给原生滚动（带惯性） */
function onPointerDown(e: PointerEvent) {
  if (e.pointerType !== 'mouse') return
  const box = scroller.value
  if (!box) return
  drag = { x: e.clientX, left: box.scrollLeft, id: e.pointerId }
  dragMoved = false
  box.setPointerCapture(e.pointerId)
  box.classList.add('dragging')
}
function onPointerMove(e: PointerEvent) {
  if (!drag || e.pointerId !== drag.id) return
  if (Math.abs(e.clientX - drag.x) > 4) dragMoved = true
  applyScroll(drag.left - (e.clientX - drag.x), true)
}
/** 轻点图表：把点击处的时间移到游标上，方便精确选起唱点 */
function onClick(e: MouseEvent) {
  if (dragMoved) { dragMoved = false; return }
  const box = scroller.value
  if (!box) return
  const x = e.clientX - box.getBoundingClientRect().left + box.scrollLeft
  applyScroll(x - viewWidth.value * 0.28, true)
  emitAnchor()
}
function onPointerUp(e: PointerEvent) {
  if (drag && e.pointerId === drag.id) {
    drag = null
    scroller.value?.classList.remove('dragging')
    if (scroller.value?.hasPointerCapture(e.pointerId)) scroller.value.releasePointerCapture(e.pointerId)
  }
}

/** 双指捏合缩放：以两指中点为锚 */
function onTouchPointerDown(e: PointerEvent) {
  if (e.pointerType === 'mouse') return
  pointers.set(e.pointerId, e.clientX)
  if (pointers.size === 2) {
    const xs = [...pointers.values()]
    pinch = { dist: Math.abs(xs[0] - xs[1]), pps: pxPerSec.value }
  }
}
function onTouchPointerMove(e: PointerEvent) {
  if (e.pointerType === 'mouse' || !pointers.has(e.pointerId)) return
  pointers.set(e.pointerId, e.clientX)
  if (pointers.size !== 2 || !pinch) return
  const xs = [...pointers.values()]
  const dist = Math.abs(xs[0] - xs[1])
  if (pinch.dist > 8 && dist > 8) {
    const box = scroller.value
    const ratio = box
      ? Math.max(0, Math.min(1, (((xs[0] + xs[1]) / 2) - box.getBoundingClientRect().left) / viewWidth.value))
      : 0.5
    setScale(pinch.pps * (dist / pinch.dist), ratio)
  }
}
function onTouchPointerUp(e: PointerEvent) {
  pointers.delete(e.pointerId)
  if (pointers.size < 2) pinch = null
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
  const box = scroller.value
  if (!el || !box) return
  const width = viewWidth.value
  const height = INNER_HEIGHT
  if (width === 0) return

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

  const pps = pxPerSec.value
  const start = box.scrollLeft / pps
  const end = start + width / pps
  const xForTime = (t: number) => t * pps - box.scrollLeft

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

  // 竖网格 + 秒数标签：密度随缩放自适应
  const span = width / pps
  const tickStep = span > 120 ? 30 : span > 60 ? 15 : span > 20 ? 10 : span > 8 ? 2 : span > 4 ? 1 : 0.5
  ctx.font = '11px system-ui, sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'top'
  // 秒数浮在纵向可视区顶部，滚到低音区也看得见
  const labelY = (bodyScroll?.scrollTop ?? 0) + 3
  const firstTick = Math.ceil(start / tickStep) * tickStep
  for (let t = firstTick; t <= end + 1e-6; t += tickStep) {
    const x = Math.round(xForTime(t)) + 0.5
    ctx.beginPath()
    ctx.moveTo(x, 0)
    ctx.lineTo(x, height)
    ctx.stroke()
    const label = tickStep < 1 ? `${t.toFixed(1)}s` : `${Math.round(t)}s`
    ctx.fillStyle = 'rgba(255, 255, 255, 0.78)'
    ctx.fillRect(x - 15, labelY - 1, 30, 14)
    ctx.fillStyle = '#b0788d'
    ctx.fillText(label, x, labelY)
  }

  const r = props.result
  if (r) {
    // 原唱逐帧音高曲线：淡色背景，让短促音符也能连成一条可对照的走向
    ctx.save()
    ctx.beginPath()
    ctx.rect(0, 0, width, height)
    ctx.clip()
    ctx.strokeStyle = 'rgba(239, 95, 151, 0.4)'
    ctx.lineWidth = 1.8
    ctx.lineJoin = 'round'
    ctx.beginPath()
    let bgDrawing = false
    let prevM: number | null = null
    // 二分找到可见区间起点，避免每帧都遍历整首歌
    let lo = 0, hi = r.times.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (r.times[mid] < start) lo = mid + 1
      else hi = mid
    }
    const frameStep = Math.max(1, Math.floor(1 / (r.frameDt || 0.02) / pps * 2))
    for (let i = Math.max(0, lo - 2); i < r.times.length; i += frameStep) {
      const t = r.times[i]
      if (t > end + 0.2) break
      const m = r.midi[i]
      if (t < start - 0.2 || m == null || !isFinite(m) || m < SCALE_MIN_MIDI || m > SCALE_MAX_MIDI) {
        bgDrawing = false
        prevM = null
        continue
      }
      // 相邻帧音高突变（识别野点/换音瞬间）不连线，避免放大后拉出长竖毛刺
      if (prevM !== null && Math.abs(m - prevM) > 4) bgDrawing = false
      prevM = m
      const px = xForTime(t)
      const py = yPixelsForMidi(m)
      if (!bgDrawing) { ctx.moveTo(px, py); bgDrawing = true }
      else ctx.lineTo(px, py)
    }
    ctx.stroke()
    ctx.restore()

    // MIDI 音符块：宽度就是真实时长，放大后能看清每个音并标出音名
    const blockH = Math.max(8, SCALE_ROW_HEIGHT * 0.66)
    for (const n of r.notes) {
      if (n.end < start || n.start > end) continue
      if (n.midi < SCALE_MIN_MIDI || n.midi > SCALE_MAX_MIDI) continue
      const x0 = xForTime(n.start)
      const w = (n.end - n.start) * pps
      const y = yPixelsForMidi(n.midi) - blockH / 2
      ctx.fillStyle = 'rgba(239, 95, 151, 0.26)'
      ctx.strokeStyle = 'rgba(217, 74, 128, 0.65)'
      ctx.lineWidth = 1
      roundRect(ctx, x0, y, Math.max(2, w - 1), blockH, Math.min(5, w / 2))
      ctx.fill()
      ctx.stroke()
      if (w > 22) {
        ctx.fillStyle = 'rgba(140, 45, 88, 0.95)'
        ctx.font = 'bold 9px system-ui, sans-serif'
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

  // 当前位置游标：固定在视野左侧 28%，自动跟随时就是播放头
  const cursorX = width * 0.28
  ctx.strokeStyle = 'rgba(34, 211, 238, 0.95)'
  ctx.lineWidth = 1.5
  ctx.beginPath()
  ctx.moveTo(cursorX, 0)
  ctx.lineTo(cursorX, height)
  ctx.stroke()
  ctx.fillStyle = '#22d3ee'
  ctx.beginPath()
  ctx.moveTo(cursorX - 5, labelY - 2)
  ctx.lineTo(cursorX + 5, labelY - 2)
  ctx.lineTo(cursorX, labelY + 5)
  ctx.closePath()
  ctx.fill()

  // 起唱点：绿色竖线 + 标签
  if (props.hasSong && props.startAt > 0) {
    const sx = xForTime(props.startAt)
    if (sx >= -20 && sx <= width + 20) {
      ctx.strokeStyle = 'rgba(46, 158, 107, 0.9)'
      ctx.lineWidth = 2
      ctx.beginPath()
      ctx.moveTo(sx, 0)
      ctx.lineTo(sx, height)
      ctx.stroke()
      const text = `起唱 ${props.startAt.toFixed(1)}s`
      ctx.font = 'bold 10px system-ui, sans-serif'
      const tw = ctx.measureText(text).width
      const tx = Math.min(width - tw - 6, Math.max(6, sx + 4))
      ctx.fillStyle = 'rgba(255, 255, 255, 0.82)'
      ctx.fillRect(tx - 3, labelY + 15, tw + 6, 14)
      ctx.fillStyle = '#2e9e6b'
      ctx.textAlign = 'left'
      ctx.textBaseline = 'top'
      ctx.fillText(text, tx, labelY + 17)
    }
  }
}
</script>

<template>
  <div
    ref="scroller"
    class="chart-scroll-x"
    @scroll.passive="onScroll"
    @click="onClick"
    @wheel="onWheel"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="onPointerUp"
    @pointercancel="onPointerUp"
    @pointerdown.capture="onTouchPointerDown"
    @pointermove.capture="onTouchPointerMove"
    @pointerup.capture="onTouchPointerUp"
    @pointercancel.capture="onTouchPointerUp"
  >
    <div class="chart-track" :style="{ width: trackWidth + 'px', height: INNER_HEIGHT + 'px' }">
      <canvas ref="canvas" class="chart-canvas" :style="{ width: viewWidth + 'px', height: INNER_HEIGHT + 'px' }"></canvas>
    </div>
  </div>
</template>
