// Regenerates plugins/voice-input/runtimeSources.ts from the runtime sources
// (plugins/voice-input/runtime/{service.py,install_model.py,install.sh}), which
// are the single source of truth. The generated module embeds them as strings
// so they survive `bun build --compile`: official plugins ship inside the single
// binary, so there is no plugin directory on disk to read them from.
//
// Run after editing any runtime file:
//   bun run scripts/generate-voice-input-sources.mjs
// plugins/voice-input/runtime.test.ts asserts the two stay in sync.

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../plugins/voice-input/', import.meta.url);
const outFile = fileURLToPath(new URL('runtimeSources.ts', root));

/** 落盘后的相对路径 → 源文件。顺序即落盘顺序，测试按同一顺序比对。 */
const FILES = [
  { target: 'service.py', source: 'runtime/service.py' },
  { target: 'install_model.py', source: 'runtime/install_model.py' },
  { target: 'install.sh', source: 'runtime/install.sh' },
];

const entries = FILES.map((file) => ({
  target: file.target,
  content: readFileSync(fileURLToPath(new URL(file.source, root)), 'utf8'),
}));

const body = entries
  .map((entry) => `  ${JSON.stringify(entry.target)}: ${JSON.stringify(entry.content)},`)
  .join('\n');

const header = [
  '// AUTO-GENERATED from plugins/voice-input/runtime/**. Do not edit by hand;',
  '// run "bun run scripts/generate-voice-input-sources.mjs" after changing the runtime.',
  '//',
  '// Embeds the runtime as JSON-escaped strings so the plugin can materialize it into',
  '// $MICA_HOME/voice-input: the compiled binary has no plugin directory to copy from.',
  '',
  '/** 落盘相对路径 → 文件内容。`install.sh` 调用同目录的 `install_model.py`。 */',
  'export const VOICE_INPUT_RUNTIME_FILES: Record<string, string> = {',
  body,
  '};',
].join('\n');

writeFileSync(outFile, `${header}\n`, 'utf-8');
const total = entries.reduce((sum, entry) => sum + entry.content.length, 0);
console.log(`Wrote ${outFile} (${entries.length} files, ${total} chars)`);
