/**
 * 离线音高分析 Worker：把整段音频 PCM 降采样后逐帧 ACF 检测，
 * 再切分音符块、汇总统计。分块让出以便回传进度，不阻塞主线程 UI。
 */
import { detectPitch, frequencyToMidi, downsample } from '../audio/pitch'
import { extractNotes, summarize, type AnalysisResult } from '../audio/notes'

const TARGET_RATE = 11025
const FRAME_SIZE = 1024
const HOP_SIZE = 256
const MIN_FREQUENCY = 70
const MAX_FREQUENCY = 1200
const PROGRESS_EVERY = 150

export interface AnalyzeRequest {
  type: 'analyze'
  pcm: Float32Array
  sampleRate: number
  duration: number
}

export type WorkerMessage =
  | { type: 'progress'; ratio: number; message: string }
  | { type: 'done'; result: AnalysisResult }
  | { type: 'error'; message: string }

const workerScope = self as unknown as {
  onmessage: ((e: MessageEvent<AnalyzeRequest>) => void) | null
  postMessage: (msg: WorkerMessage) => void
}

workerScope.onmessage = (event: MessageEvent<AnalyzeRequest>) => {
  const data = event.data
  if (data.type !== 'analyze') return
  try {
    const { pcm, sampleRate } = data
    const mono = downsample(pcm, sampleRate, TARGET_RATE)
    const frameDt = HOP_SIZE / TARGET_RATE
    const frameCount = Math.max(0, Math.floor((mono.length - FRAME_SIZE) / HOP_SIZE))
    if (!frameCount) {
      workerScope.postMessage({ type: 'error', message: '音频太短，无法分析。' } satisfies WorkerMessage)
      return
    }

    const times: number[] = new Array(frameCount)
    const midi: (number | null)[] = new Array(frameCount)
    const frame = new Float32Array(FRAME_SIZE)

    for (let i = 0; i < frameCount; i++) {
      const offset = i * HOP_SIZE
      frame.set(mono.subarray(offset, offset + FRAME_SIZE))
      const freq = detectPitch(frame, TARGET_RATE, MIN_FREQUENCY, MAX_FREQUENCY)
      times[i] = offset / TARGET_RATE
      midi[i] = freq ? frequencyToMidi(freq) : null
      if (i % PROGRESS_EVERY === 0) {
        workerScope.postMessage({
          type: 'progress',
          ratio: i / frameCount,
          message: `正在识别音高… ${Math.round((i / frameCount) * 100)}%`,
        } satisfies WorkerMessage)
      }
    }

    workerScope.postMessage({ type: 'progress', ratio: 0.98, message: '正在切分音符块…' } satisfies WorkerMessage)
    const notes = extractNotes(times, midi, frameDt)
    const duration = data.duration || mono.length / TARGET_RATE
    const result = summarize(times, midi, notes, duration, frameDt)
    workerScope.postMessage({ type: 'done', result } satisfies WorkerMessage)
  } catch (err) {
    workerScope.postMessage({
      type: 'error',
      message: err instanceof Error ? err.message : String(err),
    } satisfies WorkerMessage)
  }
}
