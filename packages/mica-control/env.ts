/**
 * 受控能力的进程环境约定。桌面运行时在会话进程启动时注入地址与归属，插件工具按这两个
 * 变量找到主进程服务；变量名只在这里写一次，宿主与插件都从这里取。
 */
export const BROWSER_URL_ENV = 'MICA_BROWSER_URL'
export const BROWSER_OWNER_ENV = 'MICA_BROWSER_OWNER'
export const TERMINAL_URL_ENV = 'MICA_TERMINAL_URL'
export const TERMINAL_OWNER_ENV = 'MICA_TERMINAL_OWNER'

