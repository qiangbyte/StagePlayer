import {defineConfig} from 'vite'
import vue from '@vitejs/plugin-vue'

// 只编译主控组件。输出窗、远程页、PDF worker 保持原地址。
export default defineConfig({
  plugins: [vue()],
  define: {'process.env.NODE_ENV': JSON.stringify('production')},
  build: {
    target: 'es2020',
    rollupOptions: {output: {inlineDynamicImports: true}},
    outDir: 'src/generated',
    lib: {entry: 'ui/index.ts', formats: ['es'], fileName: () => 'console.js'},
  },
})
