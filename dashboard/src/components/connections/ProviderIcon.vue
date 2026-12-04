<template>
  <span class="provider-icon" :class="`provider-icon--${provider}`" aria-hidden="true">
    <span class="provider-glyph" :style="{ maskImage: `url(${JSON.stringify(icons[provider])})`, WebkitMaskImage: `url(${JSON.stringify(icons[provider])})` }" />
  </span>
</template>

<script setup lang="ts">
import codex from "@/assets/providers/codex.svg";
import claude from "@/assets/providers/claude.svg";
import antigravity from "@/assets/providers/antigravity.svg";
import pi from "@/assets/providers/pi.svg";
import opencode from "@/assets/providers/opencode.svg";
import devin from "@/assets/providers/devin.svg";
const icons = { codex, claude, antigravity, pi, opencode, devin };
defineProps<{ provider: keyof typeof icons }>();
</script>

<style scoped>
.provider-icon { --icon-color: #91a7bc; display: inline-grid; place-items: center; width: 38px; height: 38px; flex: 0 0 38px; color: var(--icon-color); background: color-mix(in srgb, var(--icon-color) 10%, var(--surface-0)); border: 1px solid color-mix(in srgb, var(--icon-color) 35%, var(--border-mid)); border-radius: 8px; }
.provider-glyph { width: 24px; height: 24px; background: currentColor; mask-size: contain; mask-position: center; mask-repeat: no-repeat; -webkit-mask-size: contain; -webkit-mask-position: center; -webkit-mask-repeat: no-repeat; }
.provider-icon--codex { --icon-color: #82b6dc; }
.provider-icon--claude { --icon-color: #d6a18b; }
.provider-icon--antigravity { --icon-color: #a9a1df; }
.provider-icon--pi { --icon-color: #dfba7b; }
.provider-icon--opencode { --icon-color: #8bc4ad; }
.provider-icon--devin { --icon-color: #81c9d3; }
</style>
