import { resolve } from 'node:path';
import { resolveMicaHome } from '@packages/mica-config/brand.js';

export function getMicaHome(): string {
  return resolveMicaHome();
}

export function getConfigWebStatePath(): string {
  return resolve(getMicaHome(), 'config-web.json');
}

export function getSkillsRootPath(): string {
  return resolve(getMicaHome(), 'skills');
}

export function getPluginsRootPath(): string {
  return resolve(getMicaHome(), 'plugins');
}

/** 插件设置的落盘目录：`$MICA_HOME/plugin-settings/<pluginId>.json`。 */
export function getConfigRootPath(): string {
  return getMicaHome();
}

export function getPluginStatusPath(): string {
  return resolve(getMicaHome(), 'plugin-status.json');
}

export function getPluginStatePath(): string {
  return resolve(getMicaHome(), 'plugins-state.json');
}
