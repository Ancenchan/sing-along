import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

// 构建产物直接输出到 docs/，GitHub Pages 从 main /docs 托管。
// 浏览器端只加载静态 HTML/JS/CSS，不需要安装任何依赖或模型。
export default defineConfig({
  base: '/sing-along/',
  plugins: [vue()],
  build: {
    outDir: 'docs',
    // 保留历史 assets：GitHub Pages 的 index.html 有 10 分钟缓存，
    // 清空产物会让缓存旧 HTML 的设备加载到 404 的 JS/CSS，直接白屏。
    emptyOutDir: false,
  },
})
