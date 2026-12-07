import type { SshHost } from './Hosts.js';
import { readData } from './Hosts.js';
import { scopedHosts, type SshScope } from './Scope.js';

/**
 * 注入 system prompt 的那一段：本次会话可用的主机。
 * 只告诉模型用户已手动加入本次会话的机器；口令、私钥路径、指纹都不进 prompt。
 *
 * 段落每轮重新渲染（改完面板立刻生效），并且放在 base prompt 之后：稳定的前缀（身份、
 * 指令、项目说明）不跟着主机清单变化，prompt cache 才不会每加一台机器就整段失效。
 */

function describe(host: SshHost): string {
  const bits = [`\`${host.id}\` — ${host.user}@${host.host}:${host.port}`];
  if (host.label) bits.push(host.label);
  bits.push(host.auth === 'password' ? '密码认证' : host.auth === 'key' ? '私钥认证' : 'agent/config 认证');
  if (host.readOnly) bits.push('只读');
  return bits.join(' · ');
}

/**
 * 会话 prompt 不会注入未加入本次会话的主机。
 */
export function renderPromptSection(hosts: SshHost[]): string {
  if (hosts.length === 0) {
    // 未加入本次会话的主机不属于模型上下文；避免每个普通请求都被 SSH 配置提示打扰。
    return '';
  }
  return ['本次会话已连接的 SSH 服务器：', ...hosts.map((host) => `- 已连接：${describe(host)}`)].join('\n');
}

export function createPromptSection(dataFile: string, scope: SshScope): () => string {
  return () => {
    const data = readData(dataFile);
    // 只有本次会话实际可用的主机才进入 prompt。
    const hosts = scopedHosts(data, scope.explicit());
    if (hosts.length === 0) return '';
    return renderPromptSection(hosts);
  };
}
