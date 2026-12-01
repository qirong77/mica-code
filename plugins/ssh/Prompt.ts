import type { SshHost } from './Hosts.js';
import { readData } from './Hosts.js';
import { scopedHosts, type SshScope } from './Scope.js';

/**
 * 注入 system prompt 的那一段：本次会话可用的主机与缺少会话范围时的指引。
 * 脚本、并发、超时与输出的用法留在工具描述中。
 *
 * 清单进 prompt 而不是让模型先调一次 `ssh_hosts`：那是一次完整的模型往返，而「这台
 * 机器上能碰哪些服务器」是每个需要远程操作的任务都要先知道的事实。口令、私钥路径、
 * 指纹都不进——它们是插件内部的数据，模型只要别名。
 *
 * 段落每轮重新渲染（改完面板立刻生效），并且放在 base prompt 之后：稳定的前缀（身份、
 * 指令、项目说明）不跟着主机清单变化，prompt cache 才不会每加一台机器就整段失效。
 */

function describe(host: SshHost): string {
  const bits = [`- \`${host.id}\` — ${host.user}@${host.host}:${host.port}`];
  if (host.label) bits.push(host.label);
  bits.push(host.auth === 'password' ? '密码认证' : host.auth === 'key' ? '私钥认证' : 'agent/config 认证');
  if (host.readOnly) bits.push('只读');
  return bits.join(' · ');
}

/** `total` 是配置好的总数：本次会话一台都没勾时，模型需要知道「去面板里勾」。 */
export function renderPromptSection(hosts: SshHost[], total = hosts.length, shellApiUrl = ''): string {
  // URL 会进入模型上下文；拒绝凭据、查询参数与片段，避免把秘密带进 prompt。
  let url = '';
  try {
    const parsed = new URL(shellApiUrl.trim());
    if (['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password && parsed.pathname === '/' && !parsed.search && !parsed.hash)
      url = parsed.toString().replace(/\/$/, '');
  } catch {
    // 未配置或地址无效时不注入。
  }
  const shellApi = url
    ? [
        '',
        `已配置 shell-api：${url}`,
        '需要通过它操作对应机器时，使用本机 `run_shell` 调用 shell-ai-server 的 HTTP API，不要把它当作 SSH 主机。',
        `执行脚本：POST ${url}/shell/script，请求体使用 {"script":"...","cwd":"/可选目录","timeout":毫秒,"shell":"/bin/bash"}；检查 HTTP 状态和响应的 ok，再从 data.stdout、data.stderr、data.exitCode、data.timedOut 读取结果。`,
        'shell-api 默认无认证、无 TLS；只在可信网络或受保护的 HTTPS 代理后使用。请求超时或取消后不要自动重试写操作，因为远端状态可能未知。',
      ].join('\n')
    : '';
  if (hosts.length === 0) {
    if (total === 0) {
      return url
        ? `没有配置 SSH 主机。${shellApi}`
        : '还没有配置任何服务器：需要远程操作时请用户打开输入框上方的「SSH」，填地址、账号与认证方式后点「连接」。';
    }
    // 配了但没进本次会话：说清下一步做什么，而不是让模型以为这台机器不存在。
    return [
      `已经配置了 ${total} 台服务器，但都没有添加到本次会话，所以 \`ssh_*\` 工具用不了。`,
      '需要时请用户在「SSH」面板的服务器表里，勾上要用那台的「添加到会话」。',
    ].join('\n') + shellApi;
  }
  return ['本次会话可用的远程服务器：', ...hosts.map((host) => describe(host))].join('\n') + shellApi;
}

export function createPromptSection(dataFile: string, scope: SshScope, shellApiUrl: () => string = () => ''): () => string {
  return () => {
    const data = readData(dataFile);
    // 没有任何 SSH 主机时，插件不应为了提示用户配置 SSH 而占用 system prompt。
    // 面板仍然可以正常展示，新增机器后下一轮会自动出现这段动态提示词。
    if (data.hosts.length === 0) return '';
    return renderPromptSection(scopedHosts(data, scope.explicit()), data.hosts.length, shellApiUrl());
  };
}
