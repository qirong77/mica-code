import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';

/**
 * 「加载已解压的扩展程序」之前那几步准备工作。
 *
 * Chrome 只接受手动加载解压目录，装扩展这件事没法真的自动化；能做的是把用户在文件选择框里
 * 要找的东西先递到手上：路径进剪贴板、Finder 里定位、扩展页替他打开。
 *
 * 都由 macOS 的 `open` / `pbcopy` 完成，失败只反映在返回值里——准备失败不应该让「安装」这个
 * 动作本身报错，路径照样在文案里。
 */
export type InstallPrep = { copied: boolean; revealed: boolean; opened: boolean };

const CHROME_APPS = [
  '/Applications/Google Chrome.app',
  `${homedir()}/Applications/Google Chrome.app`,
];

function run(command: string, args: string[], input?: string): boolean {
  const result = spawnSync(command, args, { input, stdio: ['pipe', 'ignore', 'ignore'] });
  return result.status === 0;
}

export function prepareExtensionInstall(dir: string, exec = run): InstallPrep {
  if (process.platform !== 'darwin') return { copied: false, revealed: false, opened: false };
  return {
    copied: exec('pbcopy', [], dir),
    revealed: exec('open', ['-R', dir]),
    // 扩展页只对 Chrome 有意义：没装 Chrome 就不去惊动默认浏览器。
    opened: CHROME_APPS.some((app) => existsSync(app)) && exec('open', ['-a', 'Google Chrome', 'chrome://extensions/']),
  };
}
