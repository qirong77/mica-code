## 改动说明

<!-- 简述改了什么、为什么改。 -->

## 退役与兼容（涉及入口、格式或协议变更时填写）

<!-- 列出已移除的旧入口及调用方核对结果。仍需保留的兼容注明依赖方、负责模块、复查日期与退出条件；长期契约写明保留理由和验证。见 docs/maintenance.md。 -->

## 验证

- [ ] `bun run typecheck`
- [ ] 相关单元测试（`bun run test -- <path>`）
- [ ] 涉及桌面端时运行 `apps/desktop` 的 `npm test` / `npm run lint`
- [ ] 涉及官网或文档时运行 `apps/website` 的 `bun run check`、`bun run format:check` 与 `bun run build`
- [ ] 行为变化已同步 README、官网指南或对应模块文档（见 `docs/README.md`）
- [ ] 不包含 API key、会话正文、凭据或个人信息
