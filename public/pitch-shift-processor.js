/**
 * 实时变调 AudioWorklet（Rubber Band WASM，ProcessRealTime 模式）。
 * - 变调不变速：输出时长与 <audio> 的 currentTime 严格一致，时间轴/起唱点不受影响
 * - 每 128 帧 render quantum 喂一次 rb_process，retrieve 出的样本排队供后续消费
 * - port 收到 {type:'transpose', semitones} 时动态 rb_set_pitch_scale，无需重建链路
 * wasm 二进制由主线程通过 processorOptions 传入（AudioWorkletGlobalScope 没有 fetch）。
 */
const OPT_PROCESS_REALTIME = 0x00000001
const OPT_FORMANT_PRESERVED = 0x01000000
const OPT_PITCH_HIGH_QUALITY = 0x02000000
const RB_OPTIONS = OPT_PROCESS_REALTIME | OPT_FORMANT_PRESERVED | OPT_PITCH_HIGH_QUALITY

class RubberBand {
  constructor(exports, heap8, heap32) {
    this.e = exports
    this.heap8 = heap8
    this.heap32 = heap32
  }

  static async create(wasmBuffer) {
    let heap8, heap32, instance
    const imports = {
      env: {
        emscripten_notify_memory_growth: () => {
          heap8 = new Uint8Array(instance.exports.memory.buffer)
          heap32 = new Uint32Array(instance.exports.memory.buffer)
        },
      },
      wasi_snapshot_preview1: {
        proc_exit: () => 52,
        fd_read: () => 52,
        fd_close: () => 52,
        fd_seek: () => 52,
        environ_sizes_get: () => 52,
        environ_get: () => 52,
        clock_time_get: () => 52,
        fd_write: (fd, iov, iovcnt, pnum) => {
          if (fd > 2) return 52
          let num = 0
          for (let i = 0; i < iovcnt; i++) {
            const ptr = heap32[iov >> 2]
            const len = heap32[(iov + 4) >> 2]
            iov += 8
            for (let j = 0; j < len; j++) {
              const c = heap8[ptr + j]
              if (c === 0 || c === 10) { num++ }
            }
            num += len
          }
          heap32[pnum >> 2] = num
          return 0
        },
      },
    }
    const module = await WebAssembly.compile(wasmBuffer)
    instance = await WebAssembly.instantiate(module, imports)
    heap8 = new Uint8Array(instance.exports.memory.buffer)
    heap32 = new Uint32Array(instance.exports.memory.buffer)
    instance.exports._initialize()
    return new RubberBand(instance.exports, heap8, heap32)
  }

  malloc(size) { return this.e.wasm_malloc(size) }
  free(ptr) { this.e.wasm_free(ptr) }
  memWrite(ptr, data) { this.heap8.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), ptr) }
  memWritePtr(ptr, value) {
    this.heap32[ptr >> 2] = value
  }
  memReadF32(ptr, length) {
    return new Float32Array(this.heap8.subarray(ptr, ptr + length * 4).slice().buffer)
  }
  newState(sampleRate, pitchScale) { return this.e.rb_new(sampleRate, 1, RB_OPTIONS, 1, pitchScale) }
  setPitchScale(state, scale) { this.e.rb_set_pitch_scale(state, scale) }
  process(state, ptrArray, frames) { this.e.rb_process(state, ptrArray, frames, 0) }
  available(state) { return this.e.rb_available(state) }
  retrieve(state, ptrArray, frames) { return this.e.rb_retrieve(state, ptrArray, frames) }
  deleteState(state) { this.e.rb_delete(state) }
}

class PitchShiftProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super()
    this.rb = null
    this.state = 0
    this.ready = false
    this.semitones = (options.processorOptions && options.processorOptions.semitones) || 0
    this.pending = []
    this.pendingOffset = 0
    this.mono = new Float32Array(128)
    this.port.onmessage = (e) => {
      const d = e.data
      if (d && d.type === 'transpose') {
        this.semitones = d.semitones
        if (this.ready) this.rb.setPitchScale(this.state, Math.pow(2, this.semitones / 12))
      }
    }
    this.init(options.processorOptions.wasm)
  }

  async init(wasmBuffer) {
    try {
      this.rb = await RubberBand.create(wasmBuffer)
      this.state = this.rb.newState(sampleRate, Math.pow(2, this.semitones / 12))
      // 每块最多 4096 帧，远大于 render quantum
      this.ptr = this.rb.malloc(4096 * 4)
      this.ptrArray = this.rb.malloc(4)
      this.rb.memWritePtr(this.ptrArray, this.ptr)
      this.ready = true
      this.port.postMessage({ type: 'ready', latency: this.e_latency() })
    } catch (err) {
      this.port.postMessage({ type: 'error', message: String(err) })
    }
  }

  e_latency() {
    try { return this.rb.e.rb_get_latency(this.state) } catch (e) { return 0 }
  }

  process(inputs, outputs) {
    const output = outputs[0]
    if (!output || !output.length) return true
    const n = output[0].length
    for (const ch of output) ch.fill(0)
    const input = inputs[0]
    if (!this.ready || !input || !input.length) return true

    // 立体声混合为单声道（Rubber Band 只需一路，输出复制到所有声道）
    if (this.mono.length !== n) this.mono = new Float32Array(n)
    this.mono.fill(0)
    for (const ch of input) {
      for (let i = 0; i < n; i++) this.mono[i] += ch[i] / input.length
    }
    this.rb.memWrite(this.ptr, this.mono)
    this.rb.process(this.state, this.ptrArray, n)
    for (;;) {
      const avail = this.rb.available(this.state)
      if (avail < 1) break
      const recv = this.rb.retrieve(this.state, this.ptrArray, Math.min(4096, avail))
      if (recv > 0) this.pending.push(this.rb.memReadF32(this.ptr, recv))
    }
    // 从队列取 n 帧；启动延迟或偶发欠帧时补零（约 23ms）
    let k = 0
    while (k < n && this.pending.length) {
      const p = this.pending[0]
      const take = Math.min(n - k, p.length - this.pendingOffset)
      const seg = p.subarray(this.pendingOffset, this.pendingOffset + take)
      for (const ch of output) ch.set(seg, k)
      k += take
      this.pendingOffset += take
      if (this.pendingOffset >= p.length) { this.pending.shift(); this.pendingOffset = 0 }
    }
    return true
  }
}

registerProcessor('pitch-shift', PitchShiftProcessor)
