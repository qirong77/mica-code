# Figma 设计稿

Mica Code 的 UI 设计稿放在 Figma：

- 文件：Mica Code UI
- 链接：https://www.figma.com/design/dW9LhH78QZQZYTdmUUIBz4/Mica-Code-UI
- File Key：`dW9LhH78QZQZYTdmUUIBz4`

## 让 agent 读设计稿

Mica 已接入 [Framelink Figma MCP](https://github.com/GLips/Figma-Context-MCP)（`figma-developer-mcp`，stdio），

凭据存在 **Session Service 的 `app_settings`**（云端，key = `config`，`mcpServers.figma.env.FIGMA_API_KEY`），
**不进本仓库**，也不在本机任何提交物里。

改配置的正确入口是 **Mica 设置页 → MCP → `figma` → 环境变量**（名称 `FIGMA_API_KEY`，值为 `figd_` 开头的个人访问令牌）。
令牌在 Figma 的 Settings → Security → Personal access tokens 生成，需要 `file_content:read`；当前这枚 90 天有效期。

> 配置落点（排查配置问题前先看这段）：
>
> | 位置 | 作用 |
> | --- | --- |
> | Session Service `app_settings`（`<serverUrl>/v1/settings/config`） | **权威源**，云模式下读写的就是这里 |
> | `~/.mica/settings.sqlite3` 的 `settings` 表 | 云端配置的本地缓存；本地模式下才是权威 |
> | `~/.mica/config.json` | **旧路径，已不再读取**，改它不会生效 |
>
> 改完云端后，设置页需要点「重新加载」或重启才看到——界面读的是启动时的快照。

可用工具：

| 工具 | 作用 |
| --- | --- |
| `get_figma_data` | 读节点树、布局、样式、文案，用于生成代码或核对实现 |
| `download_figma_images` | 导出图片 / 图标 |

调用时传 `fileKey`，`nodeId` 可选（不传读整份文件，传了就只读那一棵子树，token 消耗和噪声都小得多）：

```
fileKey: dW9LhH78QZQZYTdmUUIBz4
nodeId:  1:2
```

## 注意

- 文件目前是空的，还没有画板；MCP 对空文件会返回 `Cannot read properties of undefined (reading 'children')`，有内容后正常。
- Framelink 是**只读**的。要让 agent 往画布里写，需要 Figma 官方的远程 MCP（`https://mcp.figma.com/mcp`），
  但它只接受白名单客户端的 OAuth，`mcp-remote` 这类通用代理会被拒（Dynamic Client Registration 403）。
