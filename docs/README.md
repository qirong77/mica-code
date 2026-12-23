# Mica Code 文档

[在线文档](https://qirong77.github.io/mica-code/docs/)提供按任务组织的操作指南。本目录保存设计参考、协议说明与素材复现方法。

## 使用指南

| 阅读路径       | 指南                                                                                                                                                                                                                    |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **开始使用**   | [快速开始](https://qirong77.github.io/mica-code/docs/getting-started/) · [模型与配置](https://qirong77.github.io/mica-code/docs/configuration/) · [桌面与浏览器](https://qirong77.github.io/mica-code/docs/desktop/)    |
| **日常工作**   | [日常开发流程](https://qirong77.github.io/mica-code/docs/workflows/) · [命令与快捷键](https://qirong77.github.io/mica-code/docs/commands/) · [远程与手机访问](https://qirong77.github.io/mica-code/docs/remote-access/) |
| **按需扩展**   | [插件与能力管理](https://qirong77.github.io/mica-code/docs/plugins/) · [Skills、MCP 与角色](https://qirong77.github.io/mica-code/docs/extensions/)                                                                      |
| **集成与原理** | [自动化与协议](https://qirong77.github.io/mica-code/docs/headless/) · [架构概览](https://qirong77.github.io/mica-code/docs/architecture/)                                                                               |

第一次使用从快速开始进入；需要连接手机、调整插件或协调子会话时，直接查看对应的日常工作与扩展指南。

使用指南的源码在 [`apps/website/src/pages/docs/`](../apps/website/src/pages/docs/)，导航与顺序由 [`apps/website/src/content/docs.ts`](../apps/website/src/content/docs.ts) 统一维护。

## 设计与维护参考

| 文档                                                                   | 内容                                                                                                                             |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| [维护者手册](../AGENT.md)                                              | 每次请求都会注入的硬规则、调试边界与模块路由；[`agent/`](../agent/) 下按模块展开（架构、CLI 运行时、存储、桌面、插件、UI、构建） |
| [会话存储架构](./cloud-session-architecture.md)                        | 本地 SQLite 与云端 Session Service：表结构、租约、压缩、对象与读写进程池                                                         |
| [仓库清理计划](./maintenance.md)                                       | 死代码、文档和兼容逻辑的退出条件，日常清理节奏与待核实项                                                                         |
| [Headless 执行层设计](./headless-design.md)                            | 无界面执行层、队列、重试、中止与 Codex 事件投影                                                                                  |
| [Codex 系驱动接入](./multica-runtime.md)                               | 参数兼容、模型解析、会话复用与错误处理                                                                                           |
| [模型图片保护](./image-processing.md)                                  | 各来源图片的统一准备、缩放、请求预算与失败降级                                                                                   |
| [会话体验卡与本地埋点](./plugin-experience.md)                         | 插件摘要卡、统一体验事件与本地统计口径                                                                                           |
| [共享包索引](../packages/README.md) · [官方插件](../plugins/README.md) | 包与插件的职责、公共入口、依赖边界和开发约定                                                                                     |
| [交互式架构图](https://qirong77.github.io/mica-code/architecture/)     | CLI 与 Desktop 运行时地图、节点搜索与依赖追踪                                                                                    |
| [开发记录](../blogs/README.md)                                         | 从 0 到 1 开发 code agent 的过程、踩坑与取舍                                                                                     |
| [官网开发说明](../apps/website/README.md)                              | 页面结构、主题、文档导航和构建验证                                                                                               |

## 历史交接与排障记录

下列文件保留原路径供追溯。它们的待办、环境与实测结果不作为当前操作说明。

- [2026-12-23 · 云端存储性能交接](./cloud-storage-performance-handoff.md)：慢请求样本及 trace 核对方法。
- [2026-12-22 · 本机会话控制通道交接](./local-session-control-handoff.md)：附着方案与当时的验证记录。
- [2026-12-21 · 桌面 UI 设计交接](./mica-ui-design-handoff.md)：原型与设计过程；评审规则见[主会话设计标准](./mica-session-standard.md)。

## 文档维护

- 产品介绍放在[项目 README](../README.md)与官网首页；操作步骤放在[官网文档源码](../apps/website/src/pages/docs/)，设计细节放在本目录或包 README。
- 使用指南围绕读者任务组织，说明前提、可复制示例与预期结果。一个主题保留一个主要位置，其余页面通过链接进入。
- handoff 标注记录日期和现行文档入口，和当前操作手册分栏；具体退役流程见[仓库清理计划](./maintenance.md)。
- 命令、配置、路径和环境变量以当前代码为准。公开行为变化时，同步 README、官网指南与对应包文档；改到 `agent/**` 的架构、路径、命令、配置或流程时，同步更新对应模块文档。
- 示例只用公开服务、明确的占位符与隔离数据。截图要标明来源，生成方法可复现。
- 网站修改运行类型检查、格式检查与静态构建（`bun run check`、`bun run format:check`、`bun run build`），并检查桌面与移动视口。完整仓库约定见[维护者手册](../AGENT.md)。
