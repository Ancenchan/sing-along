<script setup lang="ts">
import { computed } from 'vue'
import { midiToNoteName } from '../audio/notes'

const props = defineProps<{
  durationSec: number
  minMidi: number | null
  maxMidi: number | null
}>()

function formatDuration(sec: number): string {
  const m = Math.floor(sec / 60)
  const s = Math.floor(sec % 60)
  const cs = Math.floor((sec % 1) * 100)
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`
}

const durationText = computed(() => formatDuration(props.durationSec))
const minText = computed(() => (props.minMidi === null ? '--' : midiToNoteName(props.minMidi)))
const maxText = computed(() => (props.maxMidi === null ? '--' : midiToNoteName(props.maxMidi)))
const spanText = computed(() =>
  props.minMidi === null || props.maxMidi === null
    ? '--'
    : `${((props.maxMidi - props.minMidi) / 12).toFixed(1)} 八度`,
)
</script>

<template>
  <section class="stats-bar">
    <div class="stat">
      <span class="stat-label">时长</span>
      <span class="stat-value">{{ durationText }}</span>
    </div>
    <div class="stat">
      <span class="stat-label">最低音</span>
      <span class="stat-value">{{ minText }}</span>
    </div>
    <div class="stat">
      <span class="stat-label">最高音</span>
      <span class="stat-value">{{ maxText }}</span>
    </div>
    <div class="stat">
      <span class="stat-label">音域跨度</span>
      <span class="stat-value">{{ spanText }}</span>
    </div>
  </section>
</template>
