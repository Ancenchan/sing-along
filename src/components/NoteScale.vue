<script setup lang="ts">
import { midiToNoteName } from '../audio/notes'
import { SCALE_NATURAL_MIDIS } from '../audio/scale'

const props = defineProps<{
  currentMidi: number | null
  playingMidi: number | null
}>()
const emit = defineEmits<{ select: [midi: number] }>()

function isCurrent(midi: number): boolean {
  return props.currentMidi !== null && Math.round(props.currentMidi) === midi
}
</script>

<template>
  <div class="note-scale" aria-label="音高刻度，点击播放标准音">
    <button
      v-for="midi in SCALE_NATURAL_MIDIS"
      :key="midi"
      type="button"
      class="note-label"
      :class="{ current: isCurrent(midi), playing: props.playingMidi === midi }"
      :title="`播放 ${midiToNoteName(midi)} 标准音`"
      @click="emit('select', midi)"
    >
      {{ midiToNoteName(midi) }}
    </button>
  </div>
</template>
