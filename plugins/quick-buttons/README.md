# Quick Buttons

模型用 `quick_buttons` 在输入框上方放一排链接按钮。桌面端把它们排在「扩展能力」之后，空间不足时自动换行。

一句话的定位：**按钮就是一次点击能省掉的手工动作——打开一个页面。** 别的一律不做。

## 它做什么

- **链接按钮只有一种**：`{ label, url, description? }`。点一下打开地址（默认走受控浏览器，窗口挂在顶栏的浏览器图标上；受控浏览器不可用时退回系统浏览器并在按钮旁边说明）。没有「放进输入框」「开新会话」「打开文件」「弹窗」这些落点——那些各自都有更直接的做法，做成按钮只会让这一排更难读。
- **悬停看到一句话说明**：Arco Popover 先显示 `description` 与站点名（含端口）。悬停或聚焦站点名时在原位置显示完整地址，不叠加第二层提示；没有说明只显示站点。它是提示，不是摘要——长内容写在回复里。
- **整排替换，一次给完**：`quick_buttons({ buttons: [...] })` 换掉整排，`buttons: []` 收起。没有 list / add / remove：当前这一排每次都在工具结果里回给模型，不需要再开一次调用去读。
- **一排最多 6 个**，`label` 最多 12 个字。摆不下的由工具明确拒绝，让模型自己挑最常用的那几个。
- **按钮属于当前会话**：存在会话快照的 `pluginState['quick-buttons']`，切到别的对话就看不见、resume / fork 带得回来、压缩改不到它。
- **不给模型留后门**：按钮只打开地址，不承载执行、提交、发布这类会改东西的操作——点一下就跑脚本的按钮，是钓鱼最省事的样子。
- **项目配置里的选择器**：项目目录的 `.mica/quick-buttons.json` 可以声明 `selectors`，每个选择器在输入框上方是一颗胶囊（例如「需求：企微换车务…」）；悬停/点击展开宿主那层动态菜单（`view.menus`），选一项就把选中值写回本会话状态，并由提示词末尾的「当前选择」告诉模型用户正在做哪一个。选择器只列选项、不执行命令。

## 项目配置：`.mica/quick-buttons.json`

按**会话的工作目录**读：`<cwd>/.mica/quick-buttons.json`。文件缺失、不是 JSON、太大（>64 KiB）或字段写错，都当没有配置（逐条丢掉认不出的条目，不抛错）。模型那排按钮不受它影响。

```json
{
  "version": 1,
  "buttons": [{ "id": "board", "label": "看板", "url": "http://127.0.0.1:5288/", "description": "Space 需求看板" }],
  "selectors": [
    {
      "id": "demand",
      "label": "需求",
      "icon": "clipboard-list",
      "description": "没有可选项时菜单里显示的说明",
      "source": { "dir": "spaces", "entry": "space.md", "value": "slug", "label": "title", "detail": "status" }
    }
  ]
}
```

- `buttons`：与模型按钮同一份形状（`id` / `label` / `url` / `description?`），上限 6 条；点一下仍是打开地址。
- `selectors`：最多 3 个，每个最多 20 个选项（宿主菜单行数的上限）。
  - `options`：直接给数组 `[{ "value": "...", "label": "...", "detail": "..." }]`；
  - 或 `source`：读 `<cwd>/<dir>/<子目录>/<entry>` 的 frontmatter（例如 `spaces/<slug>/space.md`），
    子目录名是兜底 value / label；`dir` 必须在 cwd 里面，`entry` 只能是文件名；跳过隐藏目录、
    `_` 开头的目录与 `exclude` 里列的名字；按文件修改时间倒序。
  - `icon` 是 `PLUGIN_ICONS` 里的名字；未选中时胶囊带 accent 色。
- 选中值存在会话状态（`selections: { [selectorId]: value }`），不写回项目文件；选项集每次从配置现读，配置里删掉的选项不会被当成选中。
- 配置里没有选择器时，这一排与只有模型按钮时完全一样。

## 全部由模型决定

用户那边没有维护界面。清单里 `desktop.panel.menu: false`，所以输入框左下角「＋」菜单里**没有**「快捷按钮」这一项；面板也不给分区与表单，它只是这一排的运行期来源（`dynamicShortcuts: true`）：宿主问一次视图，插件把当前会话里的按钮摊成按钮本身，点一下回到插件的 `run`，插件再把它翻译成「打开这个地址」。

想改按钮就跟模型说一句；不想留就让它收起。

## 宿主差异

工具在所有宿主里都注册——`mica exec` / TUI 里按钮没有落点，但工具结果会把每个按钮摊平成 `标签 → 地址（说明）` 的行：

```
当前会话有 2 个快捷按钮。这个宿主里没有输入框上方的按钮，直接用下面的链接：
- 看报告 → https://example.com/report（构建报告，5 个失败的用例在最后）
```

所以 `plugin.json` 的 `requires` 里**没有** `desktop`：插件在 TUI 里照常装配，只是没有按钮，那段 `prompt` 也不渲染（不鼓励模型在没有落点的地方建按钮）。

## 存的东西

| 位置                                    | 内容                                             |
| --------------------------------------- | ------------------------------------------------ |
| 会话快照 `pluginState['quick-buttons']` | `{ version: 2, buttons: [{ id, label, url, description? }], selections: { [selectorId]: value } }`，按钮最多 6 条、选中值最多 8 条 |
| `<cwd>/.mica/quick-buttons.json`        | 项目级配置：静态按钮 + 选择器（选项来自内联 `options` 或 `source` 的 frontmatter） |

按钮 id 是小写 slug（`report`、`button-1`），由模型给或按标签派生；它是页面上的 React key、点回插件时的 key，也是这一排去重与替换的依据。历史数据里 id 或地址不合法的条目在读取时就被丢掉：宁可少一枚按钮，也不要一枚点不动的。项目配置的按钮在视图里的 id 带 `cfg-` 前缀、动作 key 带 `cfg:` 前缀，与模型那排分开认；选择器胶囊的 id / 菜单名是 `pick-<selectorId>`，菜单行的动作是 `select`、key 是 `<selectorId>:<value>`。

旧形态的字段（`kind` / `preview` / `style` / `dialog`）不再被解释：`open` 那一种本身就有 id / label / url，读回时按新形状生效、多余字段忽略；其余几种（放进输入框、开新会话、打开文件、弹窗）没有 url，读到时整条丢弃。

## 文件

| 文件                  | 作用                                                                 |
| --------------------- | -------------------------------------------------------------------- |
| `plugin.json`         | 清单：`requires` 与 `desktop.panel`（`dynamicShortcuts` + `menu: false`） |
| `index.ts`            | 入口：工具 + 视图 + prompt 段落                                      |
| `buttons.ts`          | 数据模型：校验、归一化、限额、给模型看的那几行                       |
| `QuickButtonsTool.ts` | `quick_buttons` 工具（整排替换）                                     |
| `project.ts`          | 项目配置读取：`.mica/quick-buttons.json` 的按钮与选择器（含 frontmatter `source`） |
| `panel.ts`            | 视图与动作：链接按钮、选择器胶囊 + 菜单、点选后写回选中值             |
| `browser.ts`          | 受控浏览器：按 owner 查找并复用窗口、创建标签页、显示窗口            |
| `prompt.ts`           | 什么时候该建按钮 + 「当前选择」块（只在桌面宿主里渲染）               |

按钮已被换掉、地址不合法、保存失败、受控浏览器降级分别返回 fixed code（`button_removed` / 校验失败 / 抛错 / `browser_fallback` + partial），不把可读提示正常返回误当业务成功。
