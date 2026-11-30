import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

const root = fileURLToPath(new URL('../../../..', import.meta.url))

/**
 * 探针「角色选择器」：输入框底栏那枚「默认角色」下拉。
 * 组件是正式的 `ComposerRolePicker`（`ComposerPickers.jsx`），弹层容器与真实输入条一致
 * （`getPopupContainer` 取 `.composer-picker` 的父元素），样式全部来自 `main-chat.css`。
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
  server: { port: 5241, fs: { allow: [root] } }
})
