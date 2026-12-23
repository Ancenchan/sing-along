/**
 * 把 <audio> 接进 Web Audio 的实时变调链（懒加载）：
 * MediaElementAudioSourceNode → pitch-shift AudioWorklet → destination。
 * 一旦建立就保持链路，调号回到 0 时 worklet 直通，<audio>.currentTime 仍是原始时间基准。
 */
import { getSharedContext } from './tonePlayer'

let node: AudioWorkletNode | null = null
let source: MediaElementAudioSourceNode | null = null
let boundEl: HTMLMediaElement | null = null
let loading: Promise<AudioWorkletNode> | null = null

export function isShiftReady(): boolean { return node != null }

/** 首次变调时才加载 259KB wasm；重复调用返回同一个节点 */
export function attachPitchShift(el: HTMLMediaElement, semitones: number): Promise<AudioWorkletNode> {
  if (node && boundEl === el) return Promise.resolve(node)
  if (loading) return loading
  const ctx = getSharedContext()
  loading = (async () => {
    const base = import.meta.env.BASE_URL
    const [wasm] = await Promise.all([
      fetch(`${base}rubberband.wasm`).then((r) => {
        if (!r.ok) throw new Error(`变调模块加载失败（${r.status}）`)
        return r.arrayBuffer()
      }),
      ctx.audioWorklet.addModule(`${base}pitch-shift-processor.js`),
    ])
    const worklet = new AudioWorkletNode(ctx, 'pitch-shift', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      processorOptions: { wasm, semitones },
    })
    const media = ctx.createMediaElementSource(el)
    media.connect(worklet)
    worklet.connect(ctx.destination)
    // 不 await：无用户手势时 resume() 可能长期挂起，播放由用户点击触发时自然会恢复
    if (ctx.state === 'suspended') void ctx.resume().catch(() => {})
    node = worklet
    source = media
    boundEl = el
    return worklet
  })()
  return loading.finally(() => { loading = null })
}

/** 运行中改调号：worklet 内 rb_set_pitch_scale，即时生效、不重连、不打断播放 */
export function setTranspose(semitones: number): void {
  node?.port.postMessage({ type: 'transpose', semitones })
}

/** 释放链路（清除歌曲时保留节点，仅置空引用由浏览器回收） */
export function detachPitchShift(): void {
  try { source?.disconnect() } catch { /* 已断开 */ }
  try { node?.disconnect() } catch { /* 已断开 */ }
  source = null
  node = null
  boundEl = null
}
