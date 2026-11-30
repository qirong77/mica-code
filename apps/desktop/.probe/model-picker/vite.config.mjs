import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

const root = fileURLToPath(new URL('../../../..', import.meta.url))

/**
 * 探针「模型选择器」：输入框底栏右侧那枚「服务商 / 模型 + 推理强度」。
 * 组件是正式的 `ComposerModelPicker`，输入条与真 `ChatView` 同一条类名链
 * （`.chat-composer > .chat-composer-actions > .composer-execute-tools`），
 * 所以弹层的挂载点与锚定容器和真界面一致。运行方式见 ../README.md。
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
  server: { port: 5242, fs: { allow: [root] } }
})
