/**
 * 内置会话标签（`$MICA_HOME/session-tags.json`）的规范编码与常量。
 *
 * 实现统一放在 `@packages/mica-plugin/sessionTags.js`，桌面宿主与 CLI 启动参数共用
 * 同一份编解码/合并逻辑；这里只保留桌面侧原来的导入路径。
 */
export {
  BUILTIN_TAGS_FILE,
  BUILTIN_TAGS_NAME,
  BUILTIN_TAGS_PROVIDER_ID,
  DEFAULT_BUILTIN_TAGS,
  DEFAULT_TAGS_BYTES,
  applySessionTags,
  cleanSessionTagLabel,
  decodeSessionTags,
  encodeSessionTags,
  mergeSessionTags,
  normalizeBuiltinTags,
  sessionTagsHash,
} from '@packages/mica-plugin/sessionTags.js'
