// 发布包打包：自包含单二进制 → tar.gz。
//
// 用法（由 build-binaries.yml 调用）:
//   MICA_ASSET_NAME=mica-code-darwin-arm64 \
//   MICA_BINARY=dist/release/mica-code-darwin-arm64 \
//   bun scripts/package-release.mjs
import { execSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const asset = process.env.MICA_ASSET_NAME;
if (!asset) throw new Error('需要 MICA_ASSET_NAME（如 mica-code-darwin-arm64）');

const binary = process.env.MICA_BINARY ?? join('dist', 'release', asset);
if (!existsSync(binary)) throw new Error(`二进制不存在: ${binary}`);
const stageDir = join('dist', 'stage', asset);
const outDir = process.env.MICA_OUT_DIR ?? 'dist/packages';

rmSync(stageDir, { recursive: true, force: true });
mkdirSync(stageDir, { recursive: true });
mkdirSync(outDir, { recursive: true });

// 1. 二进制（统一命名为 mica，install 时解压到 ~/.local/lib/mica/）
cpSync(binary, join(stageDir, 'mica'));
chmodSync(join(stageDir, 'mica'), 0o755);

// 2. tar.gz（GZIP=-9 与旧发布一致）
const archive = join(outDir, `${asset}.tar.gz`);
execSync(`GZIP=-9 tar -czf ${JSON.stringify(archive)} -C ${JSON.stringify(stageDir)} .`, { stdio: 'inherit' });
console.log(`Packaged ${archive}`);
