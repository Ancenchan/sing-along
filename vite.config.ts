import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

// 构建产物直接输出到 docs/，GitHub Pages 从 main /docs 托管。
// 浏览器端只加载静态 HTML/JS/CSS，不需要安装任何依赖或模型。
export default defineConfig({
  base: '/sing-along/',
  plugins: [vue()],
  build: {
    outDir: 'docs',
    emptyOutDir: true,
  },
})
