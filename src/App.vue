<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import PitchRoll from './components/PitchRoll.vue'
import { useFollowSing } from './composables/useFollowSing'
import {
  midiToNoteName, notesToCsv, type AnalysisResult,
} from './audio/notes'
import type { WorkerMessage } from './workers/analyze.worker'

const API_KEY = 'sing-along.api-base'
// 下载服务已部署并内置，打开页面即可直接用，无需再填任何地址。
const DEFAULT_API_BASE = 'https://a15069d8b83045602.app.workbuddy.host/?sharecode=YYELTSOAV5'
const apiBase = ref(DEFAULT_API_BASE)
const url = ref('')
const cookies = ref('')
const fileInput = ref<HTMLInputElement | null>(null)
const audioEl = ref<HTMLAudioElement | null>(null)

const busy = ref(false)
const progress = ref(0)
const progressText = ref('')
const error = ref('')
const hint = ref('')

const result = ref<AnalysisResult | null>(null)
const songTitle = ref('')
const zoom = ref(1)
const playhead = ref(0)
const followVersion = ref(0)
const withPlayback = ref(false)
const audioObjectUrl = ref('')

const { points, active, error: micError, meanMidi, start: startMic, stop: stopMic, clear: clearMic } = useFollowSing()

let worker: Worker | null = null
let raf = 0
let singStartAt = 0

const hasResult = computed(() => result.value != null)
const meanLabel = computed(() => (result.value?.meanMidi != null ? midiToNoteName(result.value.meanMidi) : '—'))
const rangeLabel = computed(() => {
  const r = result.value
  if (!r || r.lowestMidi == null || r.highestMidi == null) return '—'
  return `${midiToNoteName(r.lowestMidi)} → ${midiToNoteName(r.highestMidi)}`
})
const followMeanLabel = computed(() => (meanMidi.value != null ? midiToNoteName(meanMidi.value) : '—'))

onMounted(() => {
  apiBase.value = localStorage.getItem(API_KEY) || DEFAULT_API_BASE
})
onBeforeUnmount(() => {
  worker?.terminate()
  if (raf) cancelAnimationFrame(raf)
  if (audioObjectUrl.value) URL.revokeObjectURL(audioObjectUrl.value)
})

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
  // 混成单声道 PCM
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
      busy.value = false
      progress.value = 1
      progressText.value = `识别完成：${msg.result.notes.length} 个音符块`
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

/** 把音频 Blob 挂到 <audio> 供播放，同时启动识别 */
function loadAudio(blob: Blob, title: string) {
  if (audioObjectUrl.value) URL.revokeObjectURL(audioObjectUrl.value)
  audioObjectUrl.value = URL.createObjectURL(blob)
  songTitle.value = title
  result.value = null
  clearMic()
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

    // 轮询任务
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

function onPlayToggle() {
  const el = audioEl.value
  if (!el || !audioObjectUrl.value) return
  if (el.paused) void el.play().catch(() => { error.value = '播放失败，请手动点播放器。' })
  else el.pause()
}

async function onFollowToggle() {
  if (active.value) {
    stopMic()
    audioEl.value?.pause()
    return
  }
  error.value = ''
  if (!hasResult.value) { error.value = '请先完成第一步分析。'; return }
  clearMic()
  if (withPlayback.value && audioEl.value) {
    audioEl.value.currentTime = 0
    try { await audioEl.value.play() } catch { /* 用户可手动播 */ }
  }
  singStartAt = performance.now()
  const timeProvider = () =>
    withPlayback.value && audioEl.value
      ? audioEl.value.currentTime
      : (performance.now() - singStartAt) / 1000
  await startMic(timeProvider)
  if (!active.value && micError.value) error.value = micError.value
}

// 播放头 + 跟唱曲线重绘驱动
function tick() {
  if (audioEl.value && !audioEl.value.paused) playhead.value = audioEl.value.currentTime
  else if (active.value && !withPlayback.value) playhead.value = (performance.now() - singStartAt) / 1000
  if (active.value) {
    followVersion.value++
    if (!withPlayback.value && result.value && playhead.value > result.value.duration) stopMic()
  }
  raf = requestAnimationFrame(tick)
}
onMounted(() => { raf = requestAnimationFrame(tick) })

function onDownloadCsv() {
  if (!result.value) return
  const blob = new Blob([notesToCsv(result.value.notes)], { type: 'text/csv;charset=utf-8' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = `${(songTitle.value || 'pitch').replace(/[\\/:*?"<>|]/g, '_').slice(0, 40)}_notes.csv`
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}

const ZOOMS = [1, 2, 4, 8]
</script>

<template>
  <div class="app">
    <header class="head">
      <div class="brand"><span class="logo">♪</span> 跟唱音准台</div>
      <div class="steps">
        <span :class="['step', { on: hasResult }]">① 获取音乐 · 识别 MIDI 块</span>
        <span class="step-sep">→</span>
        <span :class="['step', { on: active || points.length }]">② 麦克风跟唱 · 曲线对比</span>
      </div>
    </header>

    <!-- 第一步 -->
    <section class="panel">
      <div class="panel-title">第一步 · 获取音乐并识别音高</div>
      <div class="row">
        <input v-model="url" class="input" type="text" placeholder="粘贴 B 站视频链接（BV / av / b23.tv）" @keyup.enter="onFetch" />
        <button class="btn primary" type="button" :disabled="busy" @click="onFetch">
          {{ busy ? '处理中…' : '获取并分析' }}
        </button>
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
      <div class="row or-row">
        <span class="or">或</span>
        <input ref="fileInput" class="file" type="file" accept="audio/*,.mp3,.wav,.m4a,.flac,.ogg" @change="onFile" />
        <span class="tip">直接上传本地音频（无需下载服务，识别也在浏览器完成）</span>
      </div>
      <div v-if="busy" class="progress">
        <div class="progress-track"><div class="progress-fill" :style="{ width: `${Math.round(progress * 100)}%` }" /></div>
        <span class="progress-text">{{ progressText }}</span>
      </div>
      <p v-if="error" class="msg error">{{ error }}</p>
      <p v-else-if="hint" class="msg hint">{{ hint }}</p>
    </section>

    <!-- 结果 -->
    <template v-if="hasResult && result">
      <section class="stats">
        <div class="stat"><span class="stat-label">曲目</span><strong class="stat-value small">{{ songTitle || '—' }}</strong></div>
        <div class="stat"><span class="stat-label">音符块</span><strong class="stat-value">{{ result.notes.length }}</strong></div>
        <div class="stat"><span class="stat-label">音域 P5–P95</span><strong class="stat-value small">{{ rangeLabel }}</strong></div>
        <div class="stat"><span class="stat-label">平均音</span><strong class="stat-value accent">{{ meanLabel }}</strong></div>
        <div class="stat"><span class="stat-label">时长</span><strong class="stat-value small">{{ Math.round(result.duration) }}s</strong></div>
      </section>

      <section class="chart-card">
        <div class="card-head">
          <h2>MIDI 音高块 <span class="legend"><i class="dot pink" />原唱 <i class="dot cyan" />跟唱 <i class="dash" />平均音</span></h2>
          <div class="zoom-group">
            <button v-for="z in ZOOMS" :key="z" class="zoom" :class="{ on: zoom === z }" type="button" @click="zoom = z">{{ z }}×</button>
          </div>
        </div>
        <PitchRoll :result="result" :follow-points="points" :follow-version="followVersion" :playhead="playhead" :zoom="zoom" />
      </section>

      <!-- 第二步 -->
      <section class="panel">
        <div class="panel-title">第二步 · 麦克风跟唱，看曲线与原唱是否贴合</div>
        <div class="controls">
          <button class="btn ghost" type="button" @click="onPlayToggle">▶ / ⏸ 试听原曲</button>
          <label class="check"><input v-model="withPlayback" type="checkbox" :disabled="active" /> 跟唱时播放原曲（建议戴耳机）</label>
          <button class="btn primary" :class="{ active }" type="button" @click="onFollowToggle">
            {{ active ? '停止跟唱' : '🎤 开始跟唱' }}
          </button>
        </div>
        <audio ref="audioEl" class="audio" controls preload="metadata" />
        <div class="sub-stats">
          <span>跟唱采样：<b>{{ points.length }}</b></span>
          <span>我的平均音：<b class="cyan-text">{{ followMeanLabel }}</b></span>
          <span>原唱平均音：<b class="accent-text">{{ meanLabel }}</b></span>
          <button class="btn ghost small" type="button" :disabled="!points.length" @click="clearMic(); followVersion++">清除我的曲线</button>
          <button class="btn ghost small" type="button" @click="onDownloadCsv">下载音符表 CSV</button>
        </div>
        <p v-if="micError" class="msg error">{{ micError }}</p>
        <p class="msg hint">粉块是识别出的原唱音符（含平均音虚线），青线是麦克风实时音高；横轴时间对齐，自己看贴合程度即可。</p>
      </section>
    </template>

    <footer class="foot">下载服务已内置 · 识别与跟唱全部在浏览器完成 · 零模型零依赖安装</footer>
  </div>
</template>
