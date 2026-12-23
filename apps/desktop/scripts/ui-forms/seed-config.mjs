// Seed the isolated UI-forms home: local mock provider config + demo
// workspace scripts. No real provider key or cloud endpoint is involved.
// See README.md. Usage: node seed-config.mjs <MICA_HOME> [baseUrl]
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const home = process.argv[2]
const baseUrl = process.argv[3] || 'http://127.0.0.1:8932/v1'
if (!home) throw new Error('usage: seed-config.mjs <MICA_HOME> [baseUrl]')

mkdirSync(home, { recursive: true })
const settingsPath = join(home, 'settings.sqlite3')
mkdirSync(dirname(settingsPath), { recursive: true })
const db = new DatabaseSync(settingsPath)
db.exec(
  `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY NOT NULL, value_json TEXT NOT NULL, revision INTEGER NOT NULL, updated_at INTEGER NOT NULL)`
)
const now = Date.now()
const insert = db.prepare(
  'INSERT INTO settings (key, value_json, revision, updated_at) VALUES (?, ?, 1, ?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, revision=settings.revision+1, updated_at=excluded.updated_at'
)
const config = {
  providers: [
    {
      id: 'preview',
      name: 'Preview Mock',
      protocol: 'openai_responses',
      api_base: baseUrl,
      api_key: 'preview-only',
      models: ['mock-chat'],
      effortLevels: ['low', 'medium', 'high']
    }
  ],
  defaultModel: { provider: 'preview', model: 'mock-chat', effort: 'medium' }
}
insert.run('config', JSON.stringify(config), now)
db.close()

// No title / digest helper requests: every mock request in the preview must be
// part of the visible turn script.
writeFileSync(join(home, 'plugins-state.json'), JSON.stringify({ disabled: ['session-rename', 'reply-digest'] }))

const workspace = join(home, 'workspace')
mkdirSync(join(workspace, 'src'), { recursive: true })
mkdirSync(join(workspace, 'scripts'), { recursive: true })
writeFileSync(join(workspace, 'README.md'), '# dock preview\n\nIsolated workspace for the chat dock design review.\n')
writeFileSync(
  join(workspace, 'src', 'plan.ts'),
  'export function nextStep(done: number, total: number) {\n  return done >= total ? null : done + 1\n}\n'
)
writeFileSync(
  join(workspace, 'package.json'),
  JSON.stringify(
    {
      name: 'dock-preview',
      private: true,
      scripts: {
        dev: 'node scripts/dev.mjs',
        'test:watch': 'node scripts/test-watch.mjs',
        storybook: 'node scripts/storybook.mjs',
        api: 'node scripts/api.mjs'
      }
    },
    null,
    2
  )
)
writeFileSync(
  join(workspace, 'scripts', 'dev.mjs'),
  `const started = Date.now()\nlet tick = 0\nconsole.log('VITE v6.0.0  ready in 312 ms')\nconsole.log('  ➜  Local:   http://127.0.0.1:5173/')\nsetInterval(() => {\n  tick += 1\n  console.log(\`[vite] hmr update /src/plan.ts  (\${tick})  \${Math.round((Date.now() - started) / 1000)}s\`)\n}, 4200)\n`
)
writeFileSync(
  join(workspace, 'scripts', 'test-watch.mjs'),
  `const started = Date.now()\nlet tick = 0\nconsole.log('RUN  v3.2.4  /Users/qironglin/Desktop/mica-code')\nsetInterval(() => {\n  tick += 1\n  console.log(\` ✓ src/renderer/ChatView.test.tsx (\${12 + (tick % 3)})  \${38 + (tick % 17)}ms\`)\n  if (tick % 3 === 0) console.log(' Test Files  1 passed (1)')\n  if (tick % 5 === 0) console.log(\`      Duration  \${Math.round((Date.now() - started) / 1000)}s\`)\n}, 5200)\n`
)
writeFileSync(
  join(workspace, 'scripts', 'storybook.mjs'),
  `const started = Date.now()\nlet tick = 0\nconsole.log('Storybook 8.4.0 for react-vite started')\nconsole.log('Local: http://127.0.0.1:6006/')\nsetInterval(() => {\n  tick += 1\n  console.log(\`[storybook] built \${tick} stories  \${Math.round((Date.now() - started) / 1000)}s\`)\n}, 6100)\n`
)
writeFileSync(
  join(workspace, 'scripts', 'api.mjs'),
  `const started = Date.now()\nlet tick = 0\nconsole.log('[api] listening on http://127.0.0.1:4100')\nsetInterval(() => {\n  tick += 1\n  const route = ['/v1/todo', '/v1/tasks', '/v1/plan', '/v1/health'][tick % 4]\n  console.log(\`[api] GET \${route} 200 \${2 + (tick % 9)}ms  \${Math.round((Date.now() - started) / 1000)}s\`)\n}, 3600)\n`
)
console.log(`seeded ${home}`)
console.log(`workspace ${workspace}`)
