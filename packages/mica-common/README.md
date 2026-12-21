# mica-common

`mica-common` 是 Mica Code 各 package 共享的底层工具包。它提供无业务依赖的通用类型和工具函数，用于降低 package 之间的重复实现。

## 主要能力

- `TurnPolicy` 定义单轮请求准备、工具观测、验收和用户补充输入回调。`TurnImage` 描述只在请求中传递的图片块。

- `Disposable` 相关工具，用于统一资源释放。
- 类型安全的事件总线工具。
- JSON 值类型定义。
- `Result` 成功/失败结果类型。
- `ID` 生成、token 格式化、Git 命令执行与错误格式化工具。
- 共享的图片格式、尺寸识别与原图载荷工具。

## 使用入口

```ts
import { micaCommon } from '@packages/mica-common/index.js';

const id = micaCommon.createId('item');
const tokenText = micaCommon.formatTokenCount(15320);
const errText = micaCommon.formatExecError(new Error('cmd error'));
```

图片处理能力通过同一公共入口按需导入：

```ts
import { prepareImageForApi } from '@packages/mica-common/index.js';
```

## 设计约束

- 不依赖任何产品业务包。
- 不包含 UI、agent、配置、会话等领域逻辑。
- 新增工具应保持小而稳定，适合作为跨包基础能力复用。

## 目录说明

- `disposable.ts`：资源释放接口和辅助方法。
- `processLock.ts`：非阻塞跨进程文件锁；每次申请使用唯一的 PID/UUID 标记，释放和孤儿回收只删除对应标记，稳定容器目录不主动移除。竞争时允许双方退让，由调用方重试。
- `eventBus.ts`：事件总线相关类型与实现。
- `json.ts`：JSON 类型定义。
- `result.ts`：结果类型。
- `ids.ts`：ID 生成。
- `format.ts`：token 数量格式化。
- `git.ts`：git 命令执行与错误格式化。
- `autolink.ts`：自动链接的唯一判定——`splitAutolinkPunctuation` 在全角标点处断开（CLI 与桌面端 markdown 共用），`findAutolinks` 识别纯文本里的链接（用户消息、引用块、notice、思考）。
- `promptText.ts`：消息文本归一化（剥掉媒体占位符再折叠空白）与 `comparableText` 系列，编辑重发、回退点按文本定位用户消息时共用。
- `chatQuote.ts`：「引用对话」文本约定的唯一实现（格式化、解析、插入草稿、移除、标题派生时剥离前导引用块），CLI 与桌面端按子路径 `@packages/mica-common/chatQuote.js` 引入。
- `capabilities.ts` 定义会话级能力选择和归一化规则。除关闭项外，`enabledSkills` 记录用户显式开启的按需 skill，同名关闭项优先。
- `promptControls.ts`：浏览器安全的全局 `PromptControls`、来源快照与运行时提示词检查类型，插件段键 `promptSectionKey(pluginId, sectionId)`，以及排序唯一实现 `orderPromptSections(sections, order)`——`system` 永远最前、未列入顺序表的段落排在已列出段落之后。
- `todoState.ts`：待办解析归一化与展示投影的唯一实现，TUI 面板与 desktop 计划 dock 共用；宿主只渲染，不改写模型给的状态。
- `subagentState.ts`：子代理任务按 `subagent-tasks/<sessionId>/<taskId>.json` 独立原子写入，目录指纹供轮询跳过未变记录；`isStoredSubagentTask` 统一校验记录。旧单文件数组不再支持。
- `image.ts`：共享图片准备入口 `prepareImageForApi`：识别实际格式和有效尺寸；PNG 先完整解码验证，再按面积平均把长边缩到 1568、无损重编码。够小的 PNG 保留原始字节；16bit 解码降到 8bit，不透明重编码图去掉 alpha。源 PNG 超过 16,777,216 像素在解码前拒绝，损坏 PNG 拒绝；不支持的 PNG 编码变体在尺寸安全时原样透传。JPEG/GIF/WebP 不重编码，WebP 覆盖 VP8/VP8L/VP8X。所有格式最终长边不得超过 8192，否则提示裁剪/分段。MCP 工具与 provider 请求副本共用这份策略。
- `imagePng.ts`：PNG 解码/编码（非隔行，灰度 / RGB / 灰度+alpha / RGBA 的 8bit 与 16bit，以及任意位深调色板）；在像素分配前检查上限，zlib 解压以声明扫描线字节数为输出上限。`imageResample.ts`：沿两个轴的面积平均降采样，半透明按预乘 alpha 平均。两者不依赖原生图像库。
- `networkProxy.ts`：本机网络代理的唯一判定与入口 `micaFetch`（`off` 直连 / `system` 读系统代理 / `manual` 指定 HTTP 代理；本地与私网地址始终直连；Bun 用 fetch 的 `proxy` 选项，Node 由宿主注册的 `setNodeNetworkProxyFetch` 实现）。只影响经 `micaFetch` 发出的请求，不改 `process.env`。
- `index.ts`：公共 API 聚合导出。

提示词 XML 共用 `escapePromptXml(text)` 和 `wrapPromptXml(tag, content, attributes?)`（公共入口导出；浏览器可从纯模块 `promptXml.js` 导入）。前者转义动态数据，后者保留正文的语义标签、转义属性并保护所指定的外层标签；它不解析或验证正文 XML。
