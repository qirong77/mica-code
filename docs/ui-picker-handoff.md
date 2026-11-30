# 对话选择器 UI 交接

更新时间：2026-11-30（第二轮：悬停展开）

## 这轮做了什么

### 1. 模型选择器改用 Arco Cascader

- 级联路径为「服务商 → 模型」，`expandTrigger="hover"`：鼠标移到服务商就展开右列，点模型叶子**一次**即完成选择，不再点两下。
- 搜索面板必须保持级联形态：`showSearch={{ panelMode: 'cascader' }}`。写成 `'select'` 会把两列压成一列「服务商 / 模型」的平铺列表（2026-11-30 第一张截图里看到的就是这个），看起来不再像 Cascader。
- 弹层按内容高度伸缩（`popup-inner { height: auto }`，只给两列列表 `max-height`），不再固定 260px 撑出一大块空白；`.chat-start` 的 `max-height` 只作用于角色 /「更多」菜单，模型菜单不参与，否则底部 effort 栏会被一起裁掉。
- effort 栏固定在弹层底部、整行靠左（`width: 100%; justify-content: flex-start`），档位保持单行；弹层整体再向左让 12px（`popupAlign.horizontalOffset: -12`），右缘不贴窗口。
- 支持搜索；推理强度放在同一个 Cascader 浮层底部，不额外占入口；切换模型后浮层不关，可以接着选档位。
- 空目录 / 加载失败 / 搜索无结果共用同一个占位提示。

### 2. 角色选择器统一为 Arco Select

- 与模型共用 `ComposerPickers.jsx`、同一套触发器高度与弹层皮肤；支持搜索，角色来源写在选项行。
- 模型与角色都改成 `trigger={['click', 'hover']}`：悬停 140ms 展开列表，点击照常可用。

### 3. 空会话切换不再改变输入框位置

- 选择模型 / 角色 / 推理强度的反馈从 `appendNotice`（写进对话正文）改为宿主顶部通知，空会话正文保持为空，输入框不会因为「突然有了一条消息」而换布局。

### 4. 上方按钮悬停出列表

- `renderer/src/hover-open.js` 新增 `useHoverOpen`：细指针悬停 160ms 打开，指针停在触发按钮或面板内不收起，离开 600ms 收起；触屏 / 笔不触发。
- 目录、分支两个按钮（输入框上方工具栏与底栏共用 `StatusBarAction`）接上悬停预览；悬停打开时 `autoFocus={false}`，不把焦点从草稿抢到搜索框，点击打开仍是原来的自动聚焦。
- 已有的悬停入口保持不动：「+」菜单（hover / pinned / keyboard 三态）、浏览器窗口按钮（`trigger={['click','hover']}`）、插件快捷栏的 `items/menu` 子项。

### 5. Arco 规范核对

- 资源管理器「更多操作」、插件日志路径菜单、会话右键菜单均已使用共享 `ArcoPopover + MenuList / MenuItem / MenuSeparator`（前一轮审计结论），本轮未再改。
- 旧的 `.chat-role-palette` / 自绘选择器皮肤已不在使用；`Popover.jsx` 只剩 `usePopoverDismiss` 这个关闭判定 hook。

## 主要文件

- `apps/desktop/src/renderer/src/ComposerPickers.jsx`：模型 Cascader / 角色 Select，悬停展开。
- `apps/desktop/src/renderer/src/hover-open.js`：目录 / 分支的悬停预览状态机（`shouldHoverOpen` 为纯函数）。
- `apps/desktop/src/renderer/src/App.jsx`：两个按钮接 `useHoverOpen`，悬停打开时传 `autoFocus=false`。
- `apps/desktop/src/renderer/src/CwdPicker.jsx`、`BranchPicker.jsx`：新增 `autoFocus` 参数（默认 `true`）。
- `apps/desktop/src/renderer/src/ChatView.jsx`：接入新选择器；选择反馈改 `notify`。
- `apps/desktop/src/renderer/src/chat-model-identity.js`：Cascader 选项与当前模型路径转换。
- `apps/desktop/src/renderer/assets/main-chat.css`：选择器触发器、Arco 菜单、推理强度 footer 样式；档位改成单行 flex（Arco radio-group 默认 inline-block，窄的时候会折成两行）。
- `packages/mica-config-ui/web/components/ArcoSettings.tsx`、`web/index.tsx`、`arco-settings.css`：导出 / 引入 `Cascader`。
- `agent/desktop.md`：补上悬停展开、通知反馈、不抢焦点的约定。

## 已验证

```text
apps/desktop 相关 renderer 单测：25 passed / 0 failed（选择器、空会话、悬停、菜单）
Arco 相关回归：53 passed / 0 failed（ArcoIconActions / quick-pick-anchor / history-pickers / AppHeaderActions / theme-tokens）
model picker 单测：11 passed / 0 failed（含 panelMode 必须是 cascader 的守卫）
bun run typecheck：本会话文件通过
```

`plugins/cloud-sync/*.test.ts` 反复出现与本轮无关的 typecheck 报错（其它并行会话正在改的未提交文件，错误是会变的：未使用 import / `settings` 不在 `PluginContext` 上）。本会话改到的文件没有 typecheck 报错。

本轮没有构建或重启桌面端。

## 还需要真人看一眼

1. 模型 Cascader：确认已经恢复成两列（左服务商、右模型），不是「服务商 / 模型」平铺；向上展开时是否被输入框裁切；从服务商列移到模型列、再移到推理强度 footer 是否稳定。
2. 悬停展开的手感：鼠标扫过输入框底部时，模型 / 角色是否会被误触发（延迟 140ms）；悬停目录 / 分支按钮后，能否在 600ms 内移动到面板里。
3. 空会话：切换角色 → 模型 → 推理强度，输入框应保持原位，顶部通知出现但正文仍为空。
4. 触屏 / 触控板：目录、分支按钮只应在点击时打开，不应出现悬停预览。

## 注意

- 工作区里还有其它并行会话的大量未提交改动，不要用 restore / checkout / stash 回滚整文件。
- 目录 / 分支面板本身是 `QuickPickDialog`（另一个并行会话重写的）；本轮只给它加了 `autoFocus` 参数，没有改它的定位、搜索与键盘逻辑。
