<script setup lang="ts">
/**
 * 默认就是一台普通的实时测音高仪（与 sing 一致）。
 * 可选的「添加歌曲」入口：分析出的 MIDI 音符块只作为图表背景叠上去，
 * 麦克风曲线照常画在前景，不需要走任何步骤流程。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import PitchChart from './components/PitchChart.vue'
import NoteScale from './components/NoteScale.vue'
import StatsBar from './components/StatsBar.vue'
import { usePitchSession } from './composables/usePitchSession'
import { midiToNoteName, notesToCsv, type AnalysisResult } from './audio/notes'
import { rowPositionForMidi, SCALE_ROW_COUNT, SCALE_ROW_HEIGHT } from './audio/scale'
import { playNote, stopPlayback } from './audio/tonePlayer'
import { attachPitchShift, isShiftReady, setTranspose } from './audio/pitchShift'
import type { WorkerMessage } from './workers/analyze.worker'

const API_KEY = 'sing-along.api-base'
// 下载服务已部署并内置，打开页面即可直接用，无需再填任何地址。
const DEFAULT_API_BASE = 'https://a15069d8b83045602.app.workbuddy.host/?sharecode=YYELTSOAV5'
const apiBase = ref(DEFAULT_API_BASE)
const url = ref('')
const cookies = ref('')
const fileInput = ref<HTMLInputElement | null>(null)
const audioEl = ref<HTMLAudioElement | null>(null)

const songOpen = ref(false)
const busy = ref(false)
const progress = ref(0)
const progressText = ref('')
const error = ref('')
const hint = ref('')

const result = ref<AnalysisResult | null>(null)
const songTitle = ref('')
const withPlayback = ref(false)
const audioObjectUrl = ref('')
const playhead = ref(0)
/** 调号（半音）：只偏移原唱背景与试听音频，麦克风实测音高保持真实值 */
const transpose = ref(0)
const keyBusy = ref(false)
const keyLabel = computed(() => transpose.value === 0
  ? '原调'
  : `${transpose.value > 0 ? '+' : '−'}${Math.abs(transpose.value)} key`)

/** 降调后的识别结果：给图表背景、统计标签与音符表导出用，原始 result 保持不变 */
const shiftedResult = computed<AnalysisResult | null>(() => {
  const r = result.value
  if (!r) return null
  const k = transpose.value
  if (k === 0) return r
  const shift = (m: number | null) => (m == null ? null : m + k)
  const ratio = Math.pow(2, k / 12)
  return {
    ...r,
    midi: r.midi.map(shift),
    notes: r.notes.map(n => ({
      ...n,
      midi: n.midi + k,
      note: midiToNoteName(n.midi + k),
      hz: Math.round(n.hz * ratio * 10) / 10,
    })),
    meanMidi: shift(r.meanMidi),
    lowestMidi: shift(r.lowestMidi),
    highestMidi: shift(r.highestMidi),
  }
})

const {
  state, errorMessage, currentMidi, durationSec, minMidi, maxMidi,
  samples, sampleVersion, wavBlob, isRecording, statusText,
  setTimeProvider, reset, toggle, downloadWav,
} = usePitchSession()

const playingMidi = ref<number | null>(null)
let activePlayId = 0

let worker: Worker | null = null
let raf = 0

const hasSong = computed(() => result.value != null)
const noteName = computed(() => (currentMidi.value === null ? '--' : midiToNoteName(currentMidi.value)))
const chartRef = ref<InstanceType<typeof PitchChart> | null>(null)
const zoomPercent = ref(100)
const following = ref(true)
const anchorTime = ref(0)
const startAt = ref(0)
const anchorLabel = computed(() => anchorTime.value.toFixed(1))
const startLabel = computed(() => startAt.value.toFixed(1))
function onViewChange(pps: number, follow: boolean) {
  zoomPercent.value = Math.round((pps / 90) * 100)
  following.value = follow
}
function onAnchorChange(t: number) { anchorTime.value = t }
const meanLabel = computed(() => (shiftedResult.value?.meanMidi != null ? midiToNoteName(shiftedResult.value.meanMidi) : '—'))
const rangeLabel = computed(() => {
  const r = shiftedResult.value
  if (!r || r.lowestMidi == null || r.highestMidi == null) return '—'
  return `${midiToNoteName(r.lowestMidi)} → ${midiToNoteName(r.highestMidi)}`
})
const buttonText = computed(() => {
  switch (state.value) {
    case 'recording': return '停止录音'
    case 'stopped': return '重新录音'
    case 'requesting': return '请求中…'
    default: return '开始录音'
  }
})

const chartInnerHeight = `${SCALE_ROW_COUNT * SCALE_ROW_HEIGHT}px`
const chartScroll = ref<HTMLDivElement | null>(null)

onMounted(() => {
  apiBase.value = localStorage.getItem(API_KEY) || DEFAULT_API_BASE
  nextTick(() => requestAnimationFrame(() => alignPitchView()))
  raf = requestAnimationFrame(tick)
})
onBeforeUnmount(() => {
  worker?.terminate()
  if (raf) cancelAnimationFrame(raf)
  if (audioObjectUrl.value) URL.revokeObjectURL(audioObjectUrl.value)
})

/** 把纵向视野对准某个音高（默认 E4 人声区），别一打开就停在空荡荡的高音区 */
function alignPitchView(midi: number | null = null) {
  const box = chartScroll.value
  if (!box || box.clientHeight <= 0) return
  const y = (rowPositionForMidi(midi ?? 64) + 0.5) * SCALE_ROW_HEIGHT
  box.scrollTop = Math.max(0, y - box.clientHeight / 2)
}
// 加载歌曲或换调号后，把纵向视野对准当前调号的原唱平均音
watch(() => shiftedResult.value?.meanMidi, (m) => {
  if (m != null) nextTick(() => requestAnimationFrame(() => alignPitchView(m)))
})

// 视野跟随：当前音移出可视区中部时滚到中间
watch([currentMidi, playingMidi], () => {
  const box = chartScroll.value
  if (!box) return
  const midi = currentMidi.value ?? playingMidi.value
  if (midi === null) return
  const y = (rowPositionForMidi(midi) + 0.5) * SCALE_ROW_HEIGHT
  const padding = box.clientHeight * 0.2
  if (y < box.scrollTop + padding || y > box.scrollTop + box.clientHeight - padding) {
    box.scrollTop = y - box.clientHeight / 2
  }
})

/** 样本时间戳对齐到时间轴：播放原曲用播放进度，否则用「起唱点 + 录音时长」 */
function syncTimeProvider() {
  if (withPlayback.value && hasSong.value) {
    // 原曲没真正播起来时仍按「起唱点 + 录音时长」走，避免曲线挤在一个点上
    setTimeProvider(() => {
      const el = audioEl.value
      return el && !el.paused ? el.currentTime : startAt.value + durationSec.value
    })
  } else if (hasSong.value) {
    setTimeProvider(() => startAt.value + durationSec.value)
  } else {
    setTimeProvider(null)
  }
}
watch([withPlayback, hasSong], syncTimeProvider)

function clampStart(t: number) {
  return Math.max(0, Math.min(t, result.value?.duration ?? t))
}
/** 把当前游标位置设为起唱点：曲线与试听都从这里开始 */
function setStartHere() {
  if (!hasSong.value) return
  // 换起点等于重唱一遍，清掉上一轮曲线/计时，游标才不会停在旧进度上
  if (!isRecording.value) reset()
  startAt.value = clampStart(anchorTime.value)
  if (audioEl.value) {
    try { audioEl.value.currentTime = startAt.value } catch { /* 元数据未就绪时忽略 */ }
  }
  if (!following.value) chartRef.value?.toggleFollow()
  chartRef.value?.scrollToTime(startAt.value)
  hint.value = startAt.value > 0
    ? `起唱点 ${startAt.value.toFixed(1)}s：从这段开始唱，曲线会对齐原曲背景`
    : '已回到 0s 起唱'
  syncTimeProvider()
}
function clearStart() {
  startAt.value = 0
  if (following.value) chartRef.value?.toggleFollow() // 暂停跟随，视图才不会被拉回上一轮进度
  chartRef.value?.scrollToTime(0)
  if (audioEl.value) {
    try { audioEl.value.currentTime = 0 } catch { /* 元数据未就绪 */ }
  }
  hint.value = '已清除起唱点，从 0s 开始'
  syncTimeProvider()
}

function tick() {
  const el = audioEl.value
  const v = el && !el.paused
    ? el.currentTime
    : (hasSong.value ? startAt.value + durationSec.value : durationSec.value)
  // 节流：避免每帧都触发图表重绘
  if (Math.abs(v - playhead.value) > 0.05) playhead.value = v
  raf = requestAnimationFrame(tick)
}

function onSelectNote(midi: number) {
  stopPlayback()
  try {
    activePlayId = playNote(midi, (endedId) => {
      if (endedId === activePlayId) playingMidi.value = null
    })
    playingMidi.value = midi
  } catch {
    playingMidi.value = null
  }
}

function saveApiBase() {
  const v = apiBase.value.trim()
  if (!v) {
    apiBase.value = DEFAULT_API_BASE
    localStorage.removeItem(API_KEY)
    hint.value = '已恢复内置下载服务'
    return
  }
  apiBase.value = v
  localStorage.setItem(API_KEY, v)
  hint.value = '下载服务地址已保存'
}

/** 把内置地址（可能带 ?sharecode=）拆成 origin + sharecode，并给每个请求都带上凭据参数 */
function apiConfig(): { origin: string; sharecode: string } {
  const raw = (apiBase.value || DEFAULT_API_BASE).trim()
  try {
    const u = new URL(raw)
    const sharecode = u.searchParams.get('sharecode') || ''
    u.search = ''
    u.hash = ''
    return { origin: u.toString().replace(/\/+$/, ''), sharecode }
  } catch {
    return { origin: raw.replace(/\/+$/, ''), sharecode: '' }
  }
}

function apiUrl(path: string): string {
  const { origin, sharecode } = apiConfig()
  return sharecode
    ? `${origin}${path}?sharecode=${encodeURIComponent(sharecode)}`
    : `${origin}${path}`
}

async function fetchAudioBlob(blob: Blob) {
  const arrayBuf = await blob.arrayBuffer()
  const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
  const ctx = new Ctx()
  let audioBuffer: AudioBuffer
  try {
    audioBuffer = await ctx.decodeAudioData(arrayBuf)
  } finally {
    if (ctx.state !== 'closed') void ctx.close()
  }
  const len = audioBuffer.length
  const mono = new Float32Array(len)
  const channels = audioBuffer.numberOfChannels
  for (let c = 0; c < channels; c++) {
    const data = audioBuffer.getChannelData(c)
    for (let i = 0; i < len; i++) mono[i] += data[i] / channels
  }
  return { pcm: mono, sampleRate: audioBuffer.sampleRate, duration: audioBuffer.duration }
}

function runAnalysis(pcm: Float32Array, sampleRate: number, duration: number) {
  worker?.terminate()
  worker = new Worker(new URL('./workers/analyze.worker.ts', import.meta.url), { type: 'module' })
  worker.onmessage = (e: MessageEvent<WorkerMessage>) => {
    const msg = e.data
    if (msg.type === 'progress') {
      progress.value = msg.ratio
      progressText.value = msg.message
    } else if (msg.type === 'done') {
      result.value = msg.result
      startAt.value = 0
      busy.value = false
      progress.value = 1
      progressText.value = `识别完成：${msg.result.notes.length} 个音符块`
      songOpen.value = false
      hint.value = `已加载「${songTitle.value}」，MIDI 音符块已作为背景显示在图表上`
      syncTimeProvider()
      worker?.terminate()
      worker = null
    } else {
      busy.value = false
      error.value = `识别失败：${msg.message}`
      worker?.terminate()
      worker = null
    }
  }
  worker.onerror = (e) => {
    busy.value = false
    error.value = `识别线程出错：${e.message}`
  }
  const req = { type: 'analyze' as const, pcm, sampleRate, duration }
  worker.postMessage(req, [pcm.buffer])
}

/** 把音频 Blob 挂到 <audio> 供试听，同时启动识别 */
function loadAudio(blob: Blob, title: string) {
  if (audioObjectUrl.value) URL.revokeObjectURL(audioObjectUrl.value)
  audioObjectUrl.value = URL.createObjectURL(blob)
  songTitle.value = title
  result.value = null
  playhead.value = 0
  if (audioEl.value) {
    audioEl.value.src = audioObjectUrl.value
    audioEl.value.load()
  }
  return fetchAudioBlob(blob)
}

async function onFetch() {
  error.value = ''
  hint.value = ''
  if (!url.value.trim()) { error.value = '请粘贴 B 站视频链接。'; return }
  busy.value = true
  progress.value = 0.02
  progressText.value = '正在请求下载服务…'
  try {
    const res = await fetch(apiUrl('/api/fetch'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: url.value.trim(), cookies: cookies.value.trim() }),
    })
    const data = await res.json()
    if (!res.ok || data.error) throw new Error(data.error || `服务返回 ${res.status}`)
    const jobId: string = data.jobId
    if (!jobId) throw new Error('服务未返回任务 ID')

    let title = '未命名音频'
    for (let i = 0; i < 300; i++) {
      await new Promise((r) => setTimeout(r, 800))
      const jr = await fetch(apiUrl(`/api/job/${jobId}`))
      const job = await jr.json()
      if (job.status === 'error') throw new Error(job.error || job.message || '下载失败')
      progress.value = Math.min(0.55, (job.progress || 0) / 200)
      progressText.value = job.message || '正在下载…'
      if (job.status === 'done') { title = job.title || title; break }
      if (i === 299) throw new Error('下载超时，请稍后重试')
    }

    progressText.value = '正在取回音频…'
    const ar = await fetch(apiUrl(`/api/audio/${jobId}`))
    if (!ar.ok) throw new Error(`取回音频失败（${ar.status}）`)
    const blob = await ar.blob()
    progress.value = 0.6
    progressText.value = '正在解码音频…'
    const { pcm, sampleRate, duration } = await loadAudio(blob, title)
    progressText.value = '正在识别音高…'
    runAnalysis(pcm, sampleRate, duration)
  } catch (err) {
    busy.value = false
    error.value = err instanceof Error ? err.message : String(err)
  }
}

async function onFile(event: Event) {
  error.value = ''
  hint.value = ''
  const input = event.target as HTMLInputElement
  const f = input.files?.[0]
  if (!f) return
  busy.value = true
  progress.value = 0.3
  progressText.value = '正在解码本地音频…'
  try {
    const { pcm, sampleRate, duration } = await loadAudio(f, f.name)
    progressText.value = '正在识别音高…'
    runAnalysis(pcm, sampleRate, duration)
  } catch (err) {
    busy.value = false
    error.value = `无法解码该音频：${err instanceof Error ? err.message : String(err)}`
  }
  input.value = ''
}

function clearSong() {
  audioEl.value?.pause()
  if (audioObjectUrl.value) URL.revokeObjectURL(audioObjectUrl.value)
  audioObjectUrl.value = ''
  result.value = null
  songTitle.value = ''
  playhead.value = 0
  startAt.value = 0
  withPlayback.value = false
  if (transpose.value !== 0) { transpose.value = 0; setTranspose(0) }
  setTimeProvider(null)
  hint.value = ''
  error.value = ''
  reset() // 清掉上一轮测量曲线，回到纯测量态
}

function onPlayToggle() {
  const el = audioEl.value
  if (!el || !audioObjectUrl.value) return
  if (el.paused) void el.play().catch(() => { error.value = '播放失败，请手动点播放器。' })
  else el.pause()
}

function onRecordToggle() {
  if (!isRecording.value) {
    stopPlayback()
    playingMidi.value = null
    error.value = ''
    if (hasSong.value) {
      // 拖到某处直接点录音，就把那儿当起唱点
      if (startAt.value === 0 && !following.value) {
        startAt.value = clampStart(anchorTime.value)
        hint.value = `从 ${startAt.value.toFixed(1)}s 起唱`
      }
      syncTimeProvider()
      if (withPlayback.value && audioEl.value) {
        try { audioEl.value.currentTime = startAt.value } catch { /* 元数据未就绪 */ }
        void audioEl.value.play().catch(() => { /* 用户可手动播 */ })
      }
    }
  } else {
    audioEl.value?.pause()
  }
  toggle()
}

/** 换调号：首次启用时懒加载变调链，之后运行中即时改 pitchScale，不打断播放 */
async function changeKey(delta: number) {
  const next = Math.max(-6, Math.min(6, transpose.value + delta))
  const el = audioEl.value
  if (next === transpose.value || !el || keyBusy.value) return
  keyBusy.value = true
  error.value = ''
  try {
    if (!isShiftReady()) {
      hint.value = '正在启用实时变调…'
      const worklet = await attachPitchShift(el, next)
      worklet.port.postMessage({ type: 'transpose', semitones: next })
    } else {
      setTranspose(next)
    }
    transpose.value = next
    hint.value = next === 0
      ? '已回到原调'
      : `已移调 ${Math.abs(next)} 个半音（${next < 0 ? '降' : '升'}）：背景与试听同步，节奏不变`
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
    hint.value = ''
  } finally {
    keyBusy.value = false
  }
}

function onDownloadCsv() {
  if (!shiftedResult.value) return
  const blob = new Blob([notesToCsv(shiftedResult.value.notes)], { type: 'text/csv;charset=utf-8' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = `${(songTitle.value || 'pitch').replace(/[\\/:*?"<>|]/g, '_').slice(0, 40)}_notes.csv`
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}
</script>

<template>
  <div class="app">
    <section class="current-pitch">
      <div class="pitch-main">
        <p class="note-name">{{ noteName }}</p>
        <p class="status-line" :class="{ recording: isRecording }">
          <span class="status-dot"></span>{{ statusText }}
        </p>
      </div>
      <button class="btn add-song" type="button" :class="{ on: songOpen }" @click="songOpen = !songOpen; error = ''">
        <span class="plus">＋</span>{{ hasSong ? '更换歌曲' : '添加歌曲 / B 站链接' }}
      </button>
    </section>

    <p v-if="errorMessage || error" class="error-text">{{ errorMessage || error }}</p>
    <p v-else-if="hint" class="hint-text">{{ hint }}</p>

    <!-- 可选的添加歌曲入口：不点就完全是一台普通测音高仪 -->
    <section v-if="songOpen" class="add-panel">
      <div class="panel-title">添加歌曲（可选）· 音高块会作为背景叠在图表上</div>
      <div class="row">
        <input v-model="url" class="input" type="text" placeholder="粘贴 B 站视频链接（BV / av / b23.tv）" @keyup.enter="onFetch" />
        <button class="btn primary" type="button" :disabled="busy" @click="onFetch">
          {{ busy ? '处理中…' : '获取并分析' }}
        </button>
      </div>
      <div class="row or-row">
        <span class="or">或</span>
        <input ref="fileInput" class="file" type="file" accept="audio/*,.mp3,.wav,.m4a,.flac,.ogg" @change="onFile" />
        <span class="tip">上传本地音频</span>
      </div>
      <div v-if="busy" class="progress">
        <div class="progress-track"><div class="progress-fill" :style="{ width: `${Math.round(progress * 100)}%` }" /></div>
        <span class="progress-text">{{ progressText }}</span>
      </div>
      <details class="advanced">
        <summary>高级设置（一般无需填写）</summary>
        <label class="field-label">B 站 SESSDATA（选填，下载受限时填）</label>
        <input v-model="cookies" class="input" type="password" placeholder="只粘贴 SESSDATA 的值" />
        <label class="field-label">下载服务地址（已内置，留空恢复默认）</label>
        <div class="row">
          <input v-model="apiBase" class="input" type="text" placeholder="已内置下载服务" />
          <button class="btn ghost" type="button" @click="saveApiBase">保存</button>
        </div>
      </details>
    </section>

    <section class="chart-card">
      <div class="card-head">
        <h2>音高 <span v-if="hasSong" class="legend"><i class="dot pink" />原唱 MIDI 背景 <i class="line" />我的音高 <i class="dash" />平均音</span></h2>
        <span v-if="hasSong" class="song-chip" :title="songTitle">♪ {{ songTitle }}<b v-if="transpose !== 0" class="key-chip">{{ keyLabel }}</b></span>
      </div>
      <div class="chart-toolbar">
        <span class="tool-tip">当前 {{ anchorLabel }}s · 拖动选位置</span>
        <div class="tool-btns">
          <button class="tool" type="button" aria-label="缩小" @click="chartRef?.zoomOut()">－</button>
          <span class="zoom-label">{{ zoomPercent }}%</span>
          <button class="tool" type="button" aria-label="放大" @click="chartRef?.zoomIn()">＋</button>
          <button class="tool follow" type="button" :class="{ on: following }" @click="chartRef?.toggleFollow()">跟随</button>
          <button class="tool start" type="button" :disabled="!hasSong" :class="{ on: startAt > 0 }" title="把当前位置设为起唱点" @click="setStartHere">从此起唱</button>
          <button v-if="startAt > 0" class="tool clear" type="button" :title="`清除起唱点 ${startLabel}s`" @click="clearStart">×</button>
        </div>
      </div>
      <div ref="chartScroll" class="chart-body">
        <div class="chart-inner" :style="{ height: chartInnerHeight }">
          <NoteScale :current-midi="currentMidi" :playing-midi="playingMidi" @select="onSelectNote" />
          <PitchChart
            ref="chartRef"
            :samples="samples"
            :sample-version="sampleVersion"
            :duration-sec="durationSec"
            :recording="isRecording"
            :result="shiftedResult"
            :playhead="playhead"
            :has-song="hasSong"
            :start-at="startAt"
            @view-change="onViewChange"
            @anchor-change="onAnchorChange"
          />
          <NoteScale :current-midi="currentMidi" :playing-midi="playingMidi" @select="onSelectNote" />
        </div>
      </div>
      <div class="chart-footer">A4 = 440 Hz · 仅本机分析 · 点击两侧音名可听标准音</div>
    </section>

    <!-- 歌曲信息条：有歌曲才出现，不打断测量 -->
    <section v-if="hasSong && shiftedResult" class="song-bar">
      <div class="song-stats">
        <span>音符块 <b>{{ shiftedResult.notes.length }}</b></span>
        <span>{{ transpose !== 0 ? '移调音域' : '原唱音域' }} <b>{{ rangeLabel }}</b></span>
        <span>平均音 <b class="accent-text">{{ meanLabel }}</b></span>
        <span>时长 <b>{{ Math.round(shiftedResult.duration) }}s</b></span>
      </div>
      <div class="key-control">
        <span class="key-label">调号</span>
        <button class="key-btn" type="button" :disabled="transpose <= -6 || keyBusy" @click="changeKey(-1)">－</button>
        <span class="key-value" :class="{ on: transpose !== 0 }">{{ keyLabel }}</span>
        <button class="key-btn" type="button" :disabled="transpose >= 6 || keyBusy" @click="changeKey(1)">＋</button>
        <span class="key-tip">背景与试听同步移调，不变速</span>
      </div>
      <div class="song-actions">
        <button class="btn ghost small" type="button" @click="onPlayToggle">▶ / ⏸ 试听原曲</button>
        <label class="check"><input v-model="withPlayback" type="checkbox" :disabled="isRecording" /> 跟唱时播放原曲（建议戴耳机）</label>
        <button class="btn ghost small" type="button" @click="onDownloadCsv">下载音符表</button>
        <button class="btn ghost small danger" type="button" @click="clearSong">清除歌曲</button>
      </div>
    </section>

    <!-- 播放器常驻 DOM：切歌只换 src，变调链路不必重建 -->
    <div v-show="hasSong" class="audio-wrap">
      <audio ref="audioEl" class="audio" controls preload="metadata" />
    </div>

    <StatsBar :duration-sec="durationSec" :min-midi="minMidi" :max-midi="maxMidi" />

    <div class="controls">
      <button type="button" class="reset-button" @click="reset">重置</button>
      <div class="record-control">
        <button
          type="button"
          class="record-button"
          :class="{ recording: isRecording }"
          :disabled="state === 'requesting'"
          :aria-label="buttonText"
          @click="onRecordToggle"
        >
          <svg v-if="!isRecording" viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <rect x="9" y="2" width="6" height="12" rx="3" />
            <path d="M5 10v1a7 7 0 0 0 14 0v-1" />
            <line x1="12" y1="18" x2="12" y2="22" />
          </svg>
          <span v-else class="stop-icon"></span>
        </button>
        <span class="record-label">{{ buttonText }}</span>
      </div>
      <button v-if="wavBlob && state === 'stopped'" type="button" class="download-button" @click="downloadWav">下载录音</button>
      <div v-else></div>
    </div>

    <footer class="foot">识别与跟唱全部在浏览器完成 · 歌曲只是可选背景 · 调号可实时升降，不变速</footer>
  </div>
</template>
