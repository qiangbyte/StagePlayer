<script setup lang="ts">
import {FolderOpen, Import, Plus, MicVocal, Layers3} from 'lucide-vue-next'
import {useActions} from './actions'
const actions = useActions()
function chooseFolder(){document.getElementById('pg-folder-new')?.click()}
</script>

<template>
  <svg class="stage-wave" aria-hidden="true" viewBox="0 0 520 152" fill="none">
    <defs>
      <linearGradient id="sw-spectrum">
        <stop stop-color="#30c0ed" stop-opacity="0"/><stop offset=".18" stop-color="#37cbff"/>
        <stop offset=".5" stop-color="#797bff"/><stop offset=".8" stop-color="#c885ff"/>
        <stop offset="1" stop-color="#ce87ff" stop-opacity="0"/>
      </linearGradient>
      <linearGradient id="sw-play" x1=".2" y1="0" x2=".84" y2="1">
        <stop stop-color="#d6f4ff"/><stop offset=".3" stop-color="#82b2ff"/>
        <stop offset=".65" stop-color="#8680ff"/><stop offset="1" stop-color="#d1a1ff"/>
      </linearGradient>
      <radialGradient id="sw-light">
        <stop stop-color="#8570ff" stop-opacity=".38"/><stop offset="1" stop-color="#6e67ff" stop-opacity="0"/>
      </radialGradient>
    </defs>
    <ellipse cx="260" cy="76" rx="190" ry="76" fill="url(#sw-light)"/>
    <g stroke="url(#sw-spectrum)" stroke-width="1.15">
      <path v-for="n in 23" :key="n" :opacity=".2 + .6 * n/23"
        :d="'M0 78 C68 78 80 '+(112-n*3)+' 134 '+(60+n*2)+' S190 '+(4+n*5)+' 258 76 S338 '+(151-n*5)+' 392 '+(58+n*1.5)+' S451 75 520 75'"/>
    </g>
    <path v-for="n in 3" :key="'play'+n" d="M231 47 Q231 31 246 39 L302 70 Q314 77 302 85 L246 116 Q231 124 231 107Z"
      :transform="'translate('+(-14+n*5)+' '+(7-n*3)+')'" :fill="n===3?'url(#sw-play)':'#5340b9'"
      :stroke="n===3?'#d8daff':'#958fff'" :opacity="n===1?.42:1"/>
    <path d="M254 63 V87 L275 75Z" stroke="white" stroke-width="5" stroke-linejoin="round" fill="white"/>
  </svg>
  <h2>开始编排节目</h2>
  <p>将音频、视频、图片或文稿拖到这里</p>
  <div class="start-actions">
    <button type="button" class="btn primary" id="pg-empty-folder" @click="chooseFolder"><FolderOpen :size="17"/>选择目录自动识别</button>
    <button type="button" class="btn" id="pg-empty-import" @click="actions.add('mixed')"><Import :size="17"/>导入文件</button>
    <button type="button" class="btn" id="pg-empty-blank" @click="actions.add('blank')"><Plus :size="17"/>新建空白页</button>
  </div>
  <div class="start-links">
    <button type="button" @click="actions.add('song')"><MicVocal :size="15"/>搜索诗歌</button>
    <button type="button" @click="actions.add('songset')"><Layers3 :size="15"/>创建歌曲页组</button>
  </div>
</template>
