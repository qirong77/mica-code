#!/usr/bin/env node
/**
 * desktop.mjs — local macOS desktop control, zero npm dependencies.
 *
 * Element tree / AX clicks : bin/helper (Objective-C + AXUIElement)
 * Mouse / keyboard         : bin/helper (CGEvent)
 * Screenshots              : /usr/sbin/screencapture
 *
 * Usage: node desktop.mjs <command> [args] [--json]
 * Run `node desktop.mjs help` for the command list.
 *
 * `node desktop.mjs serve` 是常驻模式：从 stdin 逐行读 JSON 请求
 * （{ id, type: 'commands' | 'step' | 'dispose', ... }），把结果逐行写回 stdout。
 * computer_use 工具启动一个常驻进程复用 helper 与元素快照（@id 跨命令有效），
 * 不再为每一步启动一次 node + helper。
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const argv = process.argv.slice(2);
const bootAsJson = argv.includes('--json');
const bootArgs = argv.filter((a) => a !== '--json');
const bootCmd = bootArgs[0] || 'help';

// stdout 只留给结果：--json 时它必须是唯一可解析的内容，诊断一律走 stderr。
function emit(line) {
  sink.emit(String(line));
}
function note(...a) {
  sink.note(a.map(String).join(' '));
}
function out(payload, text) {
  sink.payload = payload;
  if (asJson) emit(JSON.stringify(payload, null, 2));
  else emit(typeof text === 'string' ? text : JSON.stringify(payload, null, 2));
}
function fail(msg, code = 1) {
  if (!daemonMode) {
    console.error('desktop.mjs: ' + msg);
    process.exit(code);
  }
  const err = new Error(String(msg));
  err.cli = true;
  err.exitCode = code;
  throw err;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 每步命令的输出汇点：CLI 直接写进程 stdio；常驻模式收集进数组随响应返回。
let daemonMode = false;
let asJson = false;
let sink = {
  emit: (line) => process.stdout.write(String(line) + '\n'),
  note: (...a) => console.error(...a),
  stderrWrite: (text) => process.stderr.write(String(text)),
  approvalPath: '',
  payload: null,
};
// 当前步骤的参数（含命令名在 [0]），dispatchCommand 每次设置。
let currentArgs = [];

// --------------------------------------------------------------- write commands
// 会改屏幕/键盘/焦点/剪贴板/界面状态或启动 app 的命令：它们可能打断用户手上的事，
// 所以必须先经用户确认。确认由插件里的 `computer_use` 工具拿到（它问完用户才下发
// 一次性许可文件），所以这里做运行时门禁——模型绕过工具直接 shell 调这些命令会失败。
const WRITE_COMMANDS = [
  'tap',
  'act',
  'click-el',
  'focus-el',
  'move',
  'click',
  'dclick',
  'rclick',
  'drag',
  'scroll',
  'type',
  'paste',
  'key',
  'press',
  'focus',
  'launch',
  'setval',
  'clip',
];

const READ_COMMANDS = [
  'help',
  'check',
  'apps',
  'front',
  'screens',
  'size',
  'pos',
  'els',
  'tree',
  'find',
  'find-app',
  'read-el',
  'text',
  'wait-el',
  'windows',
  'winlist',
  'webtext',
  'enable-ax',
  'shot',
  'winshot',
  'highlight',
  'wait',
  'commands',
  'session-state',
];

const APPROVAL_ENV = 'MICA_COMPUTER_USE_APPROVAL';

/**
 * 写操作的运行时门禁。
 *
 * 许可文件由 `computer_use` 工具在用户点「允许」之后写入，内容是这次批准的**具体命令
 * 列表**（每条只能消费一次），所以「批准一个点击」不等于「批准之后随便点」。
 * 这不是安全边界（模型能自己造文件），而是防误用：让「没问过用户就动手」变成一条
 * 立刻失败的路径，而不是悄悄发生。
 */
function guardWriteCommand(cmd, rawArgs) {
  if (!WRITE_COMMANDS.includes(cmd)) return;
  const deny = (why) => {
    const message =
      `desktop.mjs: \`${cmd}\` 会改动屏幕或键盘状态，需要用户先确认（${why}）。\n` +
      '模型侧：改用 `computer_use` 工具，把这次要执行的步骤放进同一个 commands 数组——' +
      '用户点「允许」之后，这些命令会带着许可自动执行。';
    if (!daemonMode) {
      note(message);
      process.exit(6);
    }
    sink.note(message);
    const err = new Error('');
    err.cli = true;
    err.exitCode = 6;
    err.noMessage = true;
    throw err;
  };

  const permitPath = String(sink.approvalPath || '').trim();
  if (!permitPath) deny('没有许可文件');

  let permit;
  try {
    permit = JSON.parse(readFileSync(permitPath, 'utf8'));
  } catch {
    deny('许可文件读不到');
    return;
  }
  if (!permit || permit.v !== 1 || !Array.isArray(permit.entries)) deny('许可文件格式不对');
  if (typeof permit.expiresAt === 'number' && Date.now() > permit.expiresAt) deny('许可已过期');

  const key = JSON.stringify([cmd, ...rawArgs.map(String)]);
  const entry = permit.entries.find((item) => item && item.used !== true && item.key === key);
  if (!entry) deny('这一步不在用户批准的范围内');

  // 先消费再执行：同一条命令不能靠同一个许可跑第二次
  entry.used = true;
  entry.usedAt = Date.now();
  try {
    writeFileSync(permitPath, JSON.stringify(permit), { encoding: 'utf8', mode: 0o600 });
  } catch {
    deny('许可文件无法标记为已用');
  }
}

function coordinates(count, usage) {
  const raw = currentArgs.slice(1, count + 1);
  if (raw.length !== count || raw.some((value) => !value.trim() || !Number.isFinite(Number(value)))) fail(usage);
  return raw.map(Number);
}

/** 把 `--flag value`（或 `--flag=value`）从参数表里拆出来。 */
function splitFlag(list, flag) {
  const rest = [];
  let value;
  for (let i = 0; i < list.length; i++) {
    if (list[i] === flag && i + 1 < list.length) {
      value = list[i + 1];
      i += 1;
      continue;
    }
    if (list[i].startsWith(`${flag}=`)) {
      value = list[i].slice(flag.length + 1);
      continue;
    }
    rest.push(list[i]);
  }
  return { value, rest };
}

/** `--flag value` 的取值：缺值或下一个就是另一个 flag 时返回 undefined。 */
function argValue(flag) {
  const list = currentArgs;
  const index = list.indexOf(flag);
  if (index < 0) return undefined;
  const value = list[index + 1];
  return value === undefined || value.startsWith('--') ? undefined : value;
}

/** 位置参数里跳过 `--flag value` 组合后剩下的部分。 */
function positionals() {
  const list = currentArgs;
  const out = [];
  for (let i = 1; i < list.length; i++) {
    const current = list[i];
    if (current.startsWith('--')) {
      if (['--display', '--index'].includes(current)) i += 1;
      continue;
    }
    out.push(current);
  }
  return out;
}

// --------------------------------------------------------------- helper binary
// 布局：<runtime>/scripts/desktop.mjs + <runtime>/src/helper.m → <runtime>/bin/helper
// （也接受 desktop.mjs 与 helper.m 同目录的平铺布局）
const SELF_DIR = dirname(fileURLToPath(import.meta.url));
const RUNTIME_DIR = process.env.MICA_COMPUTER_USE_DIR
  ? resolve(process.env.MICA_COMPUTER_USE_DIR)
  : resolve(SELF_DIR, '..');
const HELPER_BIN = resolve(RUNTIME_DIR, 'bin', 'helper');
const HELPER_SRC = [resolve(RUNTIME_DIR, 'src', 'helper.m'), resolve(RUNTIME_DIR, 'helper.m')].find((p) =>
  existsSync(p),
);

function compileHelper() {
  if (!HELPER_SRC) {
    fail(
      `missing helper source: expected ${resolve(RUNTIME_DIR, 'src', 'helper.m')}\n` +
        'The computer-use runtime is incomplete (plugin installation is broken).',
      2,
    );
  }
  const binDir = dirname(HELPER_BIN);
  if (!existsSync(binDir)) mkdirSync(binDir, { recursive: true });
  note('desktop.mjs: compiling helper (first run, a few seconds)...');
  const r = spawnSync(
    'clang',
    [
      '-O2',
      '-framework',
      'ApplicationServices',
      '-framework',
      'CoreGraphics',
      '-framework',
      'Foundation',
      HELPER_SRC,
      '-o',
      HELPER_BIN,
    ],
    { encoding: 'utf8' },
  );
  if (r.error) {
    fail(
      `cannot run clang (${r.error.code || 'unknown'}). Install the Xcode Command Line Tools:\n` +
        '  xcode-select --install',
      2,
    );
  }
  if (r.status !== 0 || !existsSync(HELPER_BIN)) {
    fail(
      `failed to compile helper (needs Xcode Command Line Tools):\n${(r.stderr || '').trim()}\n` +
        '  hint: xcode-select --install  (then re-run the command)',
      2,
    );
  }
}

// 源码比二进制新就重编译：插件升级后不必手动删 bin/
function ensureHelper() {
  if (!HELPER_SRC) fail(`missing helper source under ${RUNTIME_DIR}`, 2);
  const stale = !existsSync(HELPER_BIN) || statSync(HELPER_BIN).mtimeMs < statSync(HELPER_SRC).mtimeMs;
  if (stale) compileHelper();
}

// helper 失败时把 {"error": "..."} 里的消息原样抛给人读
function helperErrorMessage(stdout, stderr, status) {
  const raw = String(stdout || '').trim();
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.error) return String(parsed.error);
    } catch {
      // fall through
    }
  }
  return String(stderr || '').trim() || `exit ${status}`;
}

function runHelperSync(a) {
  ensureHelper();
  const r = spawnSync(HELPER_BIN, a.map(String), {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  // helper 的 stderr 是诊断（例如「树已被截断」），不是结果
  if (r.stderr) sink.stderrWrite(r.stderr);
  return r;
}

// 常驻 helper（serve）：同一个进程里保留 AX 快照表，@id 跨命令有效，也省掉每步一次
// 进程启动。协议是一行一个 JSON：{id, argv} → {id, exit, stdout}。
let helperClient = null;
function ensureHelperClient() {
  if (helperClient) return helperClient;
  ensureHelper();
  const child = spawn(HELPER_BIN, ['serve'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let nextId = 1;
  let buffer = '';
  const pending = new Map();
  const client = {
    request(a) {
      return new Promise((resolvePromise, rejectPromise) => {
        if (child.exitCode !== null || child.killed) {
          rejectPromise(new Error('helper 已退出'));
          return;
        }
        const id = nextId++;
        pending.set(id, { resolve: resolvePromise, reject: rejectPromise });
        child.stdin.write(JSON.stringify({ id, argv: a.map(String) }) + '\n');
      });
    },
    kill() {
      try {
        child.kill('SIGTERM');
      } catch {
        // already gone
      }
    },
  };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      const item = pending.get(msg.id);
      if (!item) continue;
      pending.delete(msg.id);
      item.resolve({
        status: typeof msg.exit === 'number' ? msg.exit : 1,
        stdout: typeof msg.stdout === 'string' ? msg.stdout : '',
        stderr: typeof msg.stderr === 'string' ? msg.stderr : '',
      });
    }
  });
  const onDead = (error) => {
    if (helperClient === client) helperClient = null;
    for (const [, item] of pending) item.reject(error instanceof Error ? error : new Error(String(error)));
    pending.clear();
  };
  child.on('error', onDead);
  child.on('exit', (code) => onDead(new Error(`helper serve 退出（code=${code}）`)));
  helperClient = client;
  return client;
}

async function callHelper(a) {
  if (daemonMode) return ensureHelperClient().request(a);
  return runHelperSync(a);
}

async function helper(...a) {
  const r = await callHelper(a);
  if (r.status !== 0) {
    fail(`helper ${a[0]} failed: ${helperErrorMessage(r.stdout, r.stderr, r.status)}`, r.status || 1);
  }
  const raw = String(r.stdout || '').trim();
  try {
    return JSON.parse(raw);
  } catch {
    fail(`helper returned non-JSON: ${raw.slice(0, 200)}`);
  }
}

// 允许失败的调用（focus / wait-el 都要先自己判断，而不是直接退出）
async function helperTry(...a) {
  const r = await callHelper(a);
  if (r.status !== 0) {
    return { ok: false, status: r.status, error: helperErrorMessage(r.stdout, r.stderr, r.status) };
  }
  try {
    return { ok: true, status: 0, data: JSON.parse(String(r.stdout || '').trim()) };
  } catch {
    return { ok: false, status: r.status || 1, error: 'helper returned non-JSON output' };
  }
}

// 与 helper 的匹配语义保持一致（title / value / desc / role）
function nodeMatches(n, query) {
  const q = String(query).toLowerCase();
  for (const f of [n.title, n.value, n.desc, n.role]) {
    if (f && String(f).toLowerCase().includes(q)) return true;
  }
  return false;
}

// 元素的展示名：计算器等 App 把标签放在 desc，而不是 title
const nodeLabel = (n) => n.title || n.desc || n.value || '';
const round1 = (v) => Math.round(Number(v) * 10) / 10;

// ------------------------------------------------------------------ screenshots
function shotFile(path, { region, windowId } = {}) {
  const target = resolve(path);
  const a = ['-x'];
  if (windowId) a.push('-l', String(windowId));
  if (region) a.push('-R', String(region));
  a.push(target);
  const r = spawnSync('/usr/sbin/screencapture', a, { encoding: 'utf8' });
  if (r.error) fail(`cannot run screencapture: ${r.error.code || 'unknown'}`, 2);
  if (r.status !== 0) {
    fail(
      `screencapture failed (${(r.stderr || '').trim() || r.status}).\n` +
        'Screen Recording permission is missing for the app running this command.',
    );
  }
  if (!existsSync(target)) fail('screencapture produced no file');
  return { path: target, bytes: statSync(target).size };
}

// 多屏：screencapture 不带参数只截主屏，而内容可能在别的屏上——所以先问 screens。
function displayTargets(info, { display } = {}) {
  const displays = Array.isArray(info?.displays) ? info.displays : [];
  if (displays.length === 0) return [];
  if (display !== undefined) {
    const wanted = String(display).trim();
    const picked =
      displays.find((d) => String(d.index) === wanted) || displays.find((d) => String(d.id) === wanted);
    if (!picked) fail(`unknown display "${wanted}" — run \`screens\` to list index/id`, 2);
    return [picked];
  }
  // 多屏默认「前台窗口所在那块 + 其余每块各一张」：只给主屏会让模型看不到另一块上的内容
  const focus = displays.find((d) => d.front) || displays.find((d) => d.main) || displays[0];
  return [focus, ...displays.filter((d) => d !== focus)];
}

function siblingPath(path, suffix) {
  return /\.png$/i.test(path) ? `${path.slice(0, -4)}${suffix}.png` : `${path}${suffix}.png`;
}

const displayRegion = (d) =>
  `${Math.round(d.x)},${Math.round(d.y)},${Math.round(d.w)},${Math.round(d.h)}`;

function describeDisplay(d, count) {
  return (
    `屏幕 ${d.index + 1}/${count}` +
    `${d.main ? ' 主屏' : ''}${d.front ? '（前台窗口在这块）' : ''}` +
    ` ${Math.round(d.w)}x${Math.round(d.h)}pt @${Math.round(d.x)},${Math.round(d.y)}`
  );
}

// ------------------------------------------------------------------ clipboard
function pbcopy(text) {
  const r = spawnSync('/usr/bin/pbcopy', [], { input: text, encoding: 'utf8' });
  return r.status === 0;
}
function pbpaste() {
  const r = spawnSync('/usr/bin/pbpaste', [], { encoding: 'utf8' });
  return r.status === 0 ? String(r.stdout || '') : null;
}

// ------------------------------------------------------------------ commands
async function cmdCheck() {
  const info = await helper('check');
  const clt = spawnSync('xcode-select', ['-p'], { encoding: 'utf8' });
  const clang = spawnSync('clang', ['--version'], { encoding: 'utf8' });
  const payload = {
    platform: `${process.platform}-${process.arch}`,
    accessibility: Boolean(info.accessibility),
    screenRecording: Boolean(info.screenRecording),
    commandLineTools: clt.status === 0 ? (clt.stdout || '').trim() : null,
    clang: clang.status === 0 ? (clang.stdout || '').split('\n')[0].trim() : null,
  };
  const yn = (v) => (v ? 'granted' : 'DENIED');
  out(
    payload,
    [
      `Accessibility     : ${yn(payload.accessibility)}`,
      `Screen Recording  : ${yn(payload.screenRecording)}`,
      `CommandLineTools  : ${payload.commandLineTools || 'MISSING (xcode-select --install)'}`,
      `clang             : ${payload.clang || 'MISSING'}`,
      `Platform          : ${payload.platform}`,
    ].join('\n'),
  );
  if (!payload.accessibility || !payload.screenRecording) {
    note(
      '\nGrant the missing permission to the app running Mica (the desktop app), then restart it.\n' +
        'Desktop app: Settings → Computer Use → open System Settings and refresh the status.',
    );
    return 3;
  }
  return 0;
}

function helpText() {
  return `desktop.mjs - local macOS desktop control (no npm dependencies)

首选流程：tree 拿带 @id 的紧凑快照 → 按 @id 操作（tap/setval/act/click-el/focus-el）→
再 tree 只看 diff（+新增 ~变化 -移除，未列出=未变）。@id 在本次运行时进程里跨命令稳定。

  --- 元素树 / AX（首选，后台、不动鼠标）---
  tree <app> [--window N] [--limit N] [--depth N] [--coords] [--menus] [--full]
                                   紧凑快照（@id 稳定；再次调用默认只返回 diff）
  els <app> [--json]               tree 的别名（--json 输出旧版逐节点 JSON）
  find <app> <query>               按名字查找元素（流式，不受树上限约束）
  tap <app> <@id|query>            AXPress 点击元素（后台，不移动鼠标）
  act <app> <@id|query> <AXAction> 执行元素上的任意 AX 动作（AXShowMenu/AXConfirm…）
  setval <app> <@id|query> <value> 直接写控件值（绕过键盘；网页表单常不生效）
  focus-el <app> <@id|query>       把 AX 焦点设到元素上（不切换前台 app）
  click-el <app> <@id|query> [--foreground] [--button left|right] [--count N]
                                   点击元素中心：默认后台定向投递，--foreground 走系统点击
  text <app> [@id|query]           读元素文本值（验证结果用）
  wait-el <app> <query> [ms]       等元素出现（默认 10000ms）
  windows <app> / winlist <app>    AX 窗口列表（--window N 用它的 index）/ CGWindowID 列表
  webtext <app>                    网页区域纯文本（浏览器任务，免截图/OCR）
  enable-ax <app>                  运行时开启 Chrome/Electron 网页可访问性（必须先调）

  --- 坐标级键鼠（兜底）---
  screens                          所有显示器的几何 + 前台窗口落在哪块屏（多屏必看）
  size                             主屏逻辑尺寸（另报物理像素，Retina 是 2x）
  pos                              当前鼠标位置
  move <x> <y>                     移动鼠标（移动后读回校验）
  click [x y] [--app <app>]        左键点击（给 --app 则后台定向发给该 app，不移动指针）
  dclick [x y] / rclick [x y]      双击 / 右键点击（同样支持 --app）
  drag <x1> <y1> <x2> <y2> [ms]    拖拽（默认 300ms，带中间态事件）
  scroll <up|down|left|right> [n]  滚轮（也接受 scroll <dy> [dx]）
  type [--app <app>] <text>        整串打字（任意 Unicode；--app 走后定向事件）
  paste [--app <app>] <text>       剪贴板 + Cmd+V（长文本/富文本更稳，改完尽量恢复剪贴板）
  key [--app <app>] <name>         单键：enter tab esc space up down f1..f12 cmd ...
  press [--app <app>] <mod+key>    组合键：cmd+s、shift+cmd+4、ctrl+alt+delete

  --- 其他 ---
  check                            权限 + 构建环境自检
  commands                         哪些命令需要用户确认（write / read）
  shot <path> [x,y,w,h]            截图（PNG）：给区域就截区域；多屏默认截「前台窗口所在屏 + 其余各屏」
  shot <path> --display <n|id>     只截某一块屏（n 是 screens 里的 index）
  shot <path> --all                每块屏各截一张（第一张用给的路径，其余加 -d<index+1> 后缀）
  winshot <path> <windowId|app>    截单个窗口（给 app 名就取它最靠前的窗口，--index 换下一个）
  highlight <x> <y> <w> <h>        把该区域截成临时 PNG（坐标校对用）
  clip <text>                      只写剪贴板
  focus <app>                      激活 app（AX，失败退回 osascript；会等用户安静再抢焦点）
  launch <app>                     open -a 启动 app（也接受 .app 路径）
  find-app <query>                 在已安装的 app 里按名字找（返回名称/路径）
  wait <ms>
  session-state                    屏幕是否锁定（{"locked":bool}）

会改动屏幕/键盘/焦点/剪贴板/界面状态的命令（tap/act/setval/click/type/hover…）需要用户先
确认：由 computer_use 工具取得许可后经 $${APPROVAL_ENV} 传进来，直接 shell 调会被拒绝（退出码 6）。
锁屏时一律拒绝（8）；用户正在用键鼠时输入类命令会等一小段安静期，等不到报 USER_ACTIVE（7）。

Add --json for machine-readable output.`;
}

function collectImagePaths(payload) {
  const paths = [];
  const add = (p) => {
    if (typeof p !== 'string' || !p) return;
    if (!/\.(png|jpe?g|webp)$/i.test(p)) return;
    if (!paths.includes(p)) paths.push(p);
  };
  if (payload && typeof payload === 'object') {
    if (Array.isArray(payload.shots)) {
      for (const shot of payload.shots) add(shot?.path);
    }
    add(payload.path);
  }
  return paths;
}

// ------------------------------------------------------------------ dispatch
// 返回退出状态码：0 成功；非 0 会让 computer_use 工具在第一步失败处停下。
async function dispatchCommand(cmd, rawArgs) {
  const filtered = rawArgs.filter((a) => a !== '--json');
  asJson = rawArgs.includes('--json');
  const args = [cmd, ...filtered];
  currentArgs = args;

  switch (cmd) {
    case 'help':
    case '--help':
    case '-h':
      emit(helpText());
      break;

    case 'check':
      return cmdCheck();

    case 'commands':
      out(
        { write: WRITE_COMMANDS, read: READ_COMMANDS },
        `write (需要用户确认): ${WRITE_COMMANDS.join(' ')}\nread (直接可用): ${READ_COMMANDS.join(' ')}`,
      );
      break;

    case 'session-state': {
      const s = await helper('session-state');
      out(s, s.locked ? 'locked' : 'unlocked');
      break;
    }

    case 'size': {
      const s = await helper('size');
      out(s, `${s.width}x${s.height} (logical points, ${s.pixelWidth}x${s.pixelHeight} px)`);
      break;
    }

    case 'screens': {
      const info = await helper('screens');
      const lines = (info.displays || []).map(
        (d) =>
          `#${d.index} id=${d.id}${d.main ? ' main' : ''}${d.front ? ' front' : ''}` +
          ` ${Math.round(d.w)}x${Math.round(d.h)}pt @${Math.round(d.x)},${Math.round(d.y)}` +
          ` (${d.pixelWidth}x${d.pixelHeight}px, ${Number(d.scale).toFixed(1)}x)`,
      );
      const fw = info.frontWindow;
      lines.push(
        fw
          ? `前台窗口: ${fw.app || '(unknown)'}${fw.title ? ` "${fw.title}"` : ''}` +
              ` ${Math.round(fw.w)}x${Math.round(fw.h)} @${Math.round(fw.x)},${Math.round(fw.y)}` +
              ` → 屏幕 #${fw.displayIndex} (windowId ${fw.id})`
          : '前台窗口: (没有可见窗口)',
      );
      out(info, lines.join('\n'));
      break;
    }

    case 'pos': {
      const p = await helper('pos');
      out({ x: round1(p.x), y: round1(p.y) }, `${round1(p.x)},${round1(p.y)}`);
      break;
    }

    case 'shot': {
      const [path, region] = positionals();
      if (!path) fail('shot requires a path');
      if (region) {
        // 显式区域：坐标是全局逻辑点，可以跨越任意一块屏
        const r = shotFile(path, { region });
        out(r, `${r.path} (${r.bytes} bytes)`);
        break;
      }
      const info = await helper('screens');
      // `--all` 只是把「每块屏各一张」说清楚；默认行为本来就是这样
      const targets = displayTargets(info, { display: argValue('--display') });
      if (targets.length === 0) fail('screens reported no display');
      const shots = targets.map((d, i) => {
        const target = i === 0 ? resolve(path) : siblingPath(resolve(path), `-d${d.index + 1}`);
        const shot = shotFile(target, { region: displayRegion(d) });
        return { ...shot, display: d };
      });
      const primary = shots[0];
      out(
        { path: primary.path, bytes: primary.bytes, shots, frontWindow: info.frontWindow ?? null, union: info.union },
        shots
          .map((s) => `${s.path} (${s.bytes} bytes) — ${describeDisplay(s.display, info.count)}`)
          .join('\n'),
      );
      break;
    }

    case 'winshot': {
      const [path, target] = positionals();
      if (!path || !target) fail('winshot requires <path> <windowId|app>');
      let windowId = /^\d+$/.test(target) ? target : null;
      let window = null;
      if (!windowId) {
        // 按 app 截：取它最靠前的那个可见窗口；--index 换下一个
        const list = await helper('winlist', target);
        if (!Array.isArray(list) || list.length === 0) {
          fail(`no on-screen window for ${target} — run \`apps\` to see what is open`, 1);
        }
        const asked = Number(argValue('--index') ?? 0);
        const index = Number.isFinite(asked) ? Math.min(Math.max(Math.trunc(asked), 0), list.length - 1) : 0;
        window = list[index];
        windowId = String(window.id);
      }
      const r = shotFile(path, { windowId });
      out(
        { ...r, windowId, window },
        `${r.path} (${r.bytes} bytes) — window ${windowId}${window?.title ? ` "${window.title}"` : ''}`,
      );
      break;
    }

    case 'move': {
      const [x, y] = coordinates(2, 'move requires x y');
      const after = await helper('move', x, y);
      const before = after.before;
      // 没有辅助功能权限时 CGEvent 会被静默丢弃，所以必须读回校验
      const ok = Math.abs(after.x - x) <= 1.5 && Math.abs(after.y - y) <= 1.5;
      out(
        {
          requested: { x, y },
          before: { x: round1(before.x), y: round1(before.y) },
          after: { x: round1(after.x), y: round1(after.y) },
          ok,
        },
        ok
          ? `moved ${round1(before.x)},${round1(before.y)} -> ${round1(after.x)},${round1(after.y)}`
          : `MOVE FAILED (still ${round1(after.x)},${round1(after.y)}) — Accessibility permission missing for the app running this command?`,
      );
      if (!ok) return 4;
      break;
    }

    case 'click':
    case 'dclick':
    case 'rclick': {
      const button = cmd === 'rclick' ? 'right' : 'left';
      const count = cmd === 'dclick' ? 2 : 1;
      const split = splitFlag(args.slice(1), '--app');
      const app = split.value;
      const rest = split.rest;
      const start = cmd === 'click' ? rest : rest;
      const hasXY = start[0] !== undefined || start[1] !== undefined;
      let extra = [];
      if (hasXY) {
        if (
          start.length < 2 ||
          !start[0].trim() ||
          !start[1].trim() ||
          !Number.isFinite(Number(start[0])) ||
          !Number.isFinite(Number(start[1]))
        ) {
          fail(`${cmd} requires x y when given`);
        }
        extra = [Number(start[0]), Number(start[1])];
      }
      const r = await helper(
        'click',
        ...extra,
        '--button',
        button,
        '--count',
        count,
        ...(app ? ['--app', app] : []),
      );
      const payload = { at: { x: round1(r.x), y: round1(r.y) }, button, count, kind: cmd, ...(app ? { app, delivery: r.delivery || 'background' } : { delivery: 'system' }) };
      out(
        payload,
        `${cmd} at ${round1(r.x)},${round1(r.y)}${app ? `（后台 → ${app}）` : ''}`,
      );
      break;
    }

    case 'drag': {
      const [x1, y1, x2, y2] = coordinates(4, 'drag requires x1 y1 x2 y2');
      const duration = Number(args[5] ?? 300);
      if (
        (args[5] !== undefined && !args[5].trim()) ||
        !Number.isFinite(duration) ||
        duration < 0 ||
        duration > 2147483647
      )
        fail('drag duration must be between 0 and 2147483647 milliseconds');
      const r = await helper('drag', x1, y1, x2, y2, '--duration', duration);
      out(
        { from: { x: x1, y: y1 }, to: { x: x2, y: y2 }, endedAt: { x: round1(r.x), y: round1(r.y) } },
        `dragged ${x1},${y1} -> ${x2},${y2} (${duration}ms)`,
      );
      break;
    }

    case 'scroll': {
      const raw = (args[1] || 'down').toLowerCase();
      const amount = Number(args[2] || 3);
      if (!Number.isFinite(amount)) fail('scroll amount must be a number');
      // helper 的符号约定：dy>0 = 向上滚，dx>0 = 向左滚
      const table = {
        up: [amount, 0],
        down: [-amount, 0],
        left: [0, amount],
        right: [0, -amount],
      };
      let dy;
      let dx;
      if (table[raw]) {
        [dy, dx] = table[raw];
      } else if (Number.isFinite(Number(raw))) {
        dy = Number(raw);
        dx = Number(args[2] || 0);
      } else {
        fail('scroll needs a direction (up|down|left|right) or a numeric dy');
      }
      await helper('scroll', dy, dx);
      out({ direction: table[raw] ? raw : 'custom', dy, dx }, `scrolled dy=${dy} dx=${dx}`);
      break;
    }

    case 'type': {
      const split = splitFlag(args.slice(1), '--app');
      const app = split.value;
      const text = split.rest.join(' ');
      if (!text) fail('type requires text');
      await helper('type', text, ...(app ? ['--app', app] : []));
      out(
        { typed: text, ...(app ? { app, delivery: 'background' } : { delivery: 'system' }) },
        app ? `typed ${text.length} chars（后台 → ${app}）` : `typed ${text.length} chars`,
      );
      break;
    }

    case 'paste': {
      const split = splitFlag(args.slice(1), '--app');
      const app = split.value;
      const text = split.rest.join(' ');
      if (!text) fail('paste requires text');
      // macOS 没有 Node 内置剪贴板：pbcopy + Cmd+V；剪贴板不可用时退回打字
      const previous = app ? pbpaste() : null;
      if (!pbcopy(text)) {
        await helper('type', text, ...(app ? ['--app', app] : []));
        out(
          { pasted: text, method: 'type', ...(app ? { app, delivery: 'background' } : {}) },
          `typed ${text.length} chars (clipboard unavailable)`,
        );
        break;
      }
      await sleep(80);
      await helper('chord', 'cmd+v', ...(app ? ['--app', app] : []));
      // 尽量把用户原来的剪贴板放回去（期间被别的程序改写就不动它）
      if (previous) {
        await sleep(220);
        if (pbpaste() === text) pbcopy(previous);
      }
      out(
        { pasted: text, method: 'clipboard', ...(app ? { app, delivery: 'background' } : { delivery: 'system' }) },
        `pasted ${text.length} chars via clipboard${app ? `（后台 → ${app}）` : ''}`,
      );
      break;
    }

    case 'key': {
      const split = splitFlag(args.slice(1), '--app');
      const app = split.value;
      const name = split.rest[0];
      if (!name) fail('key requires a name');
      const r = await helper('key', name, ...(app ? ['--app', app] : []));
      out({ key: name, code: r.code, ...(app ? { app, delivery: 'background' } : { delivery: 'system' }) }, `key ${name}${app ? `（后台 → ${app}）` : ''}`);
      break;
    }

    case 'press': {
      const split = splitFlag(args.slice(1), '--app');
      const app = split.value;
      const chord = split.rest[0];
      if (!chord) fail('press requires a chord like cmd+s');
      await helper('chord', chord, ...(app ? ['--app', app] : []));
      out({ chord, ...(app ? { app, delivery: 'background' } : { delivery: 'system' }) }, `pressed ${chord}${app ? `（后台 → ${app}）` : ''}`);
      break;
    }

    case 'focus': {
      const app = args[1];
      if (!app) fail('focus requires an app name');
      const r = await helperTry('focus', app);
      let method = 'ax';
      if (!r.ok || !r.data || r.data.ok !== true) {
        // 用户正在用键鼠 / 锁屏不是 focus 方式的问题：不要把错误吞掉去换 osascript 绕过
        if (r.ok === false && /USER_ACTIVE|SESSION_LOCKED/.test(r.error || '')) fail(r.error, r.status || 1);
        method = 'osascript';
        const s = spawnSync('/usr/bin/osascript', ['-e', `tell application ${JSON.stringify(app)} to activate`], {
          encoding: 'utf8',
        });
        if (s.status !== 0) {
          fail(
            `focus failed for ${JSON.stringify(app)}: ${(s.stderr || '').trim() || `exit ${s.status}`}\n` +
              'Use the exact app name shown by `apps`, or launch it first.',
          );
        }
      }
      await sleep(150);
      out({ app, method }, `focused ${app} (${method})`);
      break;
    }

    case 'launch': {
      const app = args[1];
      if (!app) fail('launch requires an app name');
      const openArgs = app.includes('/') ? [app] : ['-a', app];
      const r = spawnSync('/usr/bin/open', openArgs, { encoding: 'utf8' });
      if (r.status !== 0) fail(`launch failed: ${(r.stderr || '').trim() || `exit ${r.status}`}`);
      out({ app }, `launched ${app}`);
      break;
    }

    case 'find-app': {
      const query = args.slice(1).join(' ').trim();
      if (!query) fail('find-app requires a query');
      const r = spawnSync('/usr/bin/mdfind', ['-name', query], { encoding: 'utf8' });
      const found = [];
      for (const line of String(r.stdout || '').split('\n')) {
        const path = line.trim();
        if (!path || !/\.app$/i.test(path)) continue;
        const name = path.slice(path.lastIndexOf('/') + 1).replace(/\.app$/i, '');
        if (found.some((item) => item.path === path)) continue;
        found.push({ name, path });
        if (found.length >= 12) break;
      }
      out(
        found,
        found.length
          ? found.map((item) => `${item.name} — ${item.path}`).join('\n')
          : `no installed app matched "${query}"（也可以直接 launch <app 名>）`,
      );
      break;
    }

    case 'wait': {
      const ms = Number(args[1] ?? 500);
      if ((args[1] !== undefined && !args[1].trim()) || !Number.isFinite(ms) || ms < 0 || ms > 2147483647)
        fail('wait requires milliseconds between 0 and 2147483647');
      await sleep(ms);
      out({ waitedMs: ms }, `waited ${ms}ms`);
      break;
    }

    case 'highlight': {
      const [x, y, w, h] = coordinates(4, 'highlight requires x y w h');
      if (w <= 0 || h <= 0) fail('highlight width and height must be positive');
      // 不画浮动窗口（那需要 AppKit）；直接把这块区域截出来，肉眼校对坐标最直接
      const path = resolve(tmpdir(), `mica-region-${Date.now()}.png`);
      const r = shotFile(path, { region: `${x},${y},${w},${h}` });
      out({ region: { x, y, w, h }, ...r }, `${r.path} — ${w}x${h} @${x},${y} 的真实画面（坐标校对用）`);
      break;
    }

    case 'clip': {
      const text = args.slice(1).join(' ');
      if (!pbcopy(text)) fail('pbcopy failed');
      out({ clipboard: text }, 'clipboard set');
      break;
    }

    // ---------------------------------------------------- 元素树 / AX 点击
    case 'apps': {
      const list = await helper('apps');
      out(list, list.map((a) => `${a.name} (${a.pid})`).join('\n') || '(no app with windows)');
      break;
    }

    case 'front': {
      const f = await helper('frontmost');
      out({ name: f.name, pid: f.pid }, `${f.name} (${f.pid})`);
      break;
    }

    case 'els':
    case 'tree': {
      if (!args[1]) fail('els requires an app name');
      if (asJson) {
        // 旧版逐节点 JSON（text 命令与脚本仍用它）
        const nodes = await helper('tree', ...args.slice(1), '--json');
        out(nodes);
      } else {
        // 紧凑快照文本：helper 直接生成（含 @id 与 diff 标记），不要在这里 parse 成 JSON
        const r = await callHelper(['tree', ...args.slice(1)]);
        if (r.status !== 0) fail(`helper tree failed: ${helperErrorMessage(r.stdout, r.stderr, r.status)}`);
        emit(String(r.stdout || '').trim());
      }
      break;
    }

    case 'find': {
      if (!args[1] || !args[2]) fail('find requires <app> <query>');
      const nodes = await helper('find', ...args.slice(1));
      out(
        nodes,
        nodes.length
          ? nodes
              .map(
                (n) =>
                  `${n.role} "${nodeLabel(n)}"${n.pressable ? ' [可点]' : ''} @${Math.round(n.cx ?? 0)},${Math.round(n.cy ?? 0)}`,
              )
              .join('\n')
          : `no element matched "${args[2]}"`,
      );
      break;
    }

    case 'tap': {
      if (!args[1] || !args[2]) fail('tap requires <app> <target>');
      const r = await helper('press', ...args.slice(1));
      const target = args[2];
      out(
        r,
        target.startsWith('@')
          ? `tapped ${r.role} "${r.title}" (${target}, background AXPress)`
          : `tapped ${r.role} "${r.title}" at ${Math.round(r.cx)},${Math.round(r.cy)} (background AXPress)`,
      );
      break;
    }

    case 'act': {
      if (!args[1] || !args[2] || !args[3]) fail('act requires <app> <@id|query> <AXAction>');
      const r = await helper('act', ...args.slice(1));
      out(r, `performed ${r.action} on ${r.role} "${r.title}"`);
      break;
    }

    case 'click-el': {
      if (!args[1] || !args[2]) fail('click-el requires <app> <@id|query>');
      const r = await helper('click-el', ...args.slice(1));
      out(
        r,
        `clicked ${args[2]} at ${Math.round(r.x)},${Math.round(r.y)}` +
          ` (${r.delivery === 'background' ? 'background window-targeted' : 'system click'})`,
      );
      break;
    }

    case 'focus-el': {
      if (!args[1] || !args[2]) fail('focus-el requires <app> <@id|query>');
      const r = await helper('focus-el', ...args.slice(1));
      out(r, `focused element ${args[2]} in ${args[1]} (AX, no app switch)`);
      break;
    }

    case 'read-el': {
      if (!args[1] || !args[2]) fail('read-el requires <app> <@id|query>');
      const r = await helper('read-el', ...args.slice(1));
      out(
        { role: r.role, label: r.title, value: r.value },
        r.value ? `${r.role}${r.title ? ` "${r.title}"` : ''}: ${r.value}` : '(no text value)',
      );
      break;
    }

    case 'setval': {
      if (!args[1] || !args[2] || args[3] === undefined) {
        fail('setval requires <app> <target> <value>');
      }
      const r = await helper('setval', args[1], args[2], args[3]);
      out(r, `set "${args[2]}" -> ${JSON.stringify(args[3])}`);
      break;
    }

    case 'text': {
      if (!args[1]) fail('text requires an app name');
      const query = args[2];
      if (query && query.startsWith('@')) {
        const r = await helper('read-el', args[1], query);
        out(
          { role: r.role, label: r.title, value: r.value },
          r.value ? `${r.role}${r.title ? ` "${r.title}"` : ''}: ${r.value}` : '(no text value)',
        );
        break;
      }
      const nodes = (await helper('tree', args[1], '--json')).filter((n) => n.value && String(n.value).trim());
      const picked = query ? nodes.filter((n) => nodeMatches(n, query)) : nodes;
      const items = picked.map((n) => ({
        role: n.role,
        label: nodeLabel(n),
        value: String(n.value),
      }));
      out(
        items,
        items.length
          ? items.map((i) => `${i.role}${i.label ? ` "${i.label}"` : ''}: ${i.value}`).join('\n')
          : '(no text values)',
      );
      break;
    }

    case 'wait-el': {
      if (!args[1] || !args[2]) fail('wait-el requires <app> <query> [timeoutMs]');
      const timeout = Number(args[3] ?? 10000);
      if (
        (args[3] !== undefined && !args[3].trim()) ||
        !Number.isFinite(timeout) ||
        timeout < 0 ||
        timeout > 2147483647
      )
        fail('wait-el timeout must be between 0 and 2147483647 milliseconds');
      const started = Date.now();
      const r = await helperTry('wait-el', args[1], args[2], '--timeout', timeout);
      const waited = Date.now() - started;
      if (!r.ok) {
        out({ found: false, waitedMs: waited, error: r.error }, `timeout: "${args[2]}" not found in ${timeout}ms`);
        return 5;
      }
      out(
        { found: true, waitedMs: r.data.waited_ms ?? waited, role: r.data.role, text: r.data.text },
        `found "${args[2]}" after ${r.data.waited_ms ?? waited}ms (${r.data.role}: ${r.data.text})`,
      );
      break;
    }

    case 'webtext': {
      if (!args[1]) fail('webtext requires an app name');
      const items = await helper('webtext', args[1]);
      out(items, items.map((i) => i.text).join('\n') || '(no web content)');
      break;
    }

    case 'enable-ax': {
      if (!args[1]) fail('enable-ax requires an app name');
      const r = await helper('enable-ax', args[1]);
      out(r, r.ok ? 'web accessibility enabled' : 'no web area found (not a browser, or the page exposes none)');
      break;
    }

    case 'windows': {
      if (!args[1]) fail('windows requires an app name');
      const list = await helper('windows', args[1]);
      out(
        list,
        list
          .map(
            (w) =>
              `[${w.index}] ${w.title || '(untitled)'}` +
              `${w.w !== undefined ? ` ${Math.round(w.w)}x${Math.round(w.h)} @${Math.round(w.x)},${Math.round(w.y)}` : ''}`,
          )
          .join('\n') || '(no windows)',
      );
      break;
    }

    default:
      fail(`unknown command: ${cmd}. Run \`node desktop.mjs help\`.`);
  }
  return 0;
}

// ------------------------------------------------------------------ daemon
async function serveMain() {
  daemonMode = true;
  ensureHelper();
  const { createInterface } = await import('node:readline');
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let queue = Promise.resolve();
  let idleTimer = null;
  let closed = false;
  const writeLine = (msg) => {
    try {
      process.stdout.write(JSON.stringify(msg) + '\n');
    } catch {
      // parent gone
    }
  };
  const shutdown = () => {
    if (closed) return;
    closed = true;
    if (idleTimer) clearTimeout(idleTimer);
    if (helperClient) helperClient.kill();
    process.exit(0);
  };
  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => shutdown(), 30 * 60 * 1000);
    if (typeof idleTimer.unref === 'function') idleTimer.unref();
  };
  resetIdle();

  async function handleRequest(req) {
    if (!req || typeof req !== 'object') return;
    const id = req.id;
    if (req.type === 'commands') {
      writeLine({ id, ok: true, write: WRITE_COMMANDS, read: READ_COMMANDS });
      return;
    }
    if (req.type === 'dispose') {
      writeLine({ id, ok: true });
      shutdown();
      return;
    }
    if (req.type !== 'step') {
      writeLine({ id, ok: false, status: 1, stdout: '', stderr: 'unknown request type', images: [] });
      return;
    }
    const step = req.step && typeof req.step === 'object' ? req.step : {};
    const cmd = typeof step.cmd === 'string' ? step.cmd : '';
    const stepArgs = Array.isArray(step.args) ? step.args.map((v) => String(v)) : [];
    if (!cmd) {
      writeLine({ id, ok: false, status: 1, stdout: '', stderr: 'missing step.cmd', images: [] });
      return;
    }
    if (req.batchStart && cmd !== 'begin-batch') {
      try {
        await ensureHelperClient().request(['begin-batch']);
      } catch {
        // helper 起不来时下面的命令会自己报错
      }
    }
    const stdout = [];
    const stderr = [];
    const OUTPUT_LIMIT = 1024 * 1024;
    let outputChars = 0;
    let overflow = false;
    const push = (target, value) => {
      if (overflow) return;
      const text = String(value);
      outputChars += text.length;
      if (outputChars > OUTPUT_LIMIT) {
        overflow = true;
        return;
      }
      target.push(text);
    };
    const stepSink = {
      emit: (line) => push(stdout, line),
      note: (...a) => push(stderr, a.map(String).join(' ')),
      stderrWrite: (text) => {
        const s = String(text).trimEnd();
        if (s) push(stderr, s);
      },
      approvalPath: typeof req.approval === 'string' ? req.approval : '',
      payload: null,
    };
    sink = stepSink;
    let status = 0;
    try {
      guardWriteCommand(cmd, stepArgs);
      status = await dispatchCommand(cmd, stepArgs);
    } catch (error) {
      if (error && error.cli) {
        status = error.exitCode || 1;
        if (!error.noMessage && error.message) stderr.push(`desktop.mjs: ${error.message}`);
      } else {
        status = 1;
        stderr.push(`desktop.mjs: ${error && error.message ? error.message : String(error)}`);
      }
    }
    if (overflow) {
      status = 1;
      stderr.push('运行时输出超过 1 MiB，已停止');
    }
    writeLine({
      id,
      ok: true,
      status: Number.isInteger(status) ? status : 0,
      stdout: stdout.join('\n'),
      stderr: stderr.join('\n'),
      images: collectImagePaths(stepSink.payload),
    });
  }

  rl.on('line', (line) => {
    resetIdle();
    queue = queue.then(async () => {
      let req;
      try {
        req = JSON.parse(line);
      } catch {
        return;
      }
      await handleRequest(req);
    });
  });
  rl.on('close', () => {
    queue = queue.then(() => shutdown());
  });
  process.stdin.on('error', () => shutdown());
  await new Promise(() => {});
}

// ------------------------------------------------------------------ entry
async function main() {
  if (bootCmd === 'serve') {
    await serveMain();
    return;
  }
  daemonMode = false;
  asJson = bootAsJson;
  const rawArgs = argv.slice(argv.indexOf(bootCmd) + 1);
  sink = {
    emit: (line) => process.stdout.write(String(line) + '\n'),
    note: (...a) => console.error(...a),
    stderrWrite: (text) => process.stderr.write(String(text)),
    approvalPath: process.env[APPROVAL_ENV] || '',
    payload: null,
  };
  guardWriteCommand(bootCmd, rawArgs);
  await dispatchCommand(bootCmd, rawArgs);
}

main().catch((e) => fail(e?.message || String(e)));
