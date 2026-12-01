import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

const root = fileURLToPath(new URL('../../../..', import.meta.url))

/**
 * 探针「消息脚注」：每一行消息下面那一排（复制、引用、已完成 · 耗时、日期时间）。
 * 行是正式的 `MessageRowView`（`ChatView.jsx`），样式全部来自 `main-chat.css`。
 * 运行方式见 ../README.md。
 */
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [react(), tailwindcss()],
  resolve: {
    dedupe: ['react', 'react-dom'],
    alias: [
      { find: /^(apps|plugins)\//, replacement: `${root}/$1/` },
      { find: '@packages', replacement: resolve(root, 'packages') },
      {
        find: '@mica-config-ui/web',
        replacement: resolve(root, 'packages/mica-config-ui/web/index.tsx')
      },
      {
        find: '@mica-config-ui/plugin-icons',
        replacement: resolve(root, 'packages/mica-config-ui/web/pluginIcons.tsx')
      },
      { find: '@plugins', replacement: resolve(root, 'plugins') },
      { find: '@renderer', replacement: resolve(root, 'apps/desktop/src/renderer/src') }
    ]
  },
  server: { port: 5243, fs: { allow: [root] } }
})
