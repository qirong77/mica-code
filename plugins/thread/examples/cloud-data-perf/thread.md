# 云服务端数据性能优化

## 要干什么
优化 mica-code 桌面端与云端会话服务（Session Service）之间的数据性能：从本机日志里的慢操作、高频轮询、慢面板和重试切入，找出有证据的性能问题，做低风险改动并验证。
完成标准：问题有日志证据 → 改动落地 → 针对性测试与 typecheck 通过 → 量出改前改后收益，并写清遗留与无法确认的部分。不做没有证据的猜测式重构。

## 最近做了些什么
- 2026-12-18 17:56 · [records/2026-12-18-1756-eqjqrh.md](records/2026-12-18-1756-eqjqrh.md) — 落地两处优化：租约重试链限 10s、目录快照复用省 /running 往返；19 测试通过
- 2026-12-18 17:49 · [records/2026-12-18-1749-piwdlh.md](records/2026-12-18-1749-piwdlh.md) — 建日志基线（54 万行）：running 占 invoke 68%、轮询与目录成对 5,102 次、断连等 24.8s
- 2026-12-18 17:25 · [records/2026-12-18-1725-piwdlh.md](records/2026-12-18-1725-piwdlh.md) — 确认日志窗口 12-16→12-18 与面板慢事件构成：185 条冷启动、97 条往返慢

## 关键路径
- 主仓库：/Users/qironglin/Desktop/mica-code
  - 主要改动位：apps/desktop/src/host/cloud-session-client.js（云端客户端、轮询、租约）
  - 相关：apps/desktop/src/host/stats-running*.js、packages/mica-config/settingsClient.ts
  - 不要动：apps/session-service 的线上数据目录（只读巡检）
- 本机日志：~/Library/Logs/mica（JSONL，按日期分文件）
- 云端服务：阿里云北京的 Session Service，运维方式见仓库 AGENT.md §3.3

## 约束与验证
- 只改有日志证据的问题；低风险补丁不夹带设计改动。
- 不构建、不重启用户正在用的实例；不碰其它会话正在改的文件。
- 验证：针对性单测（cloud-session-client / stats-running）、bun run typecheck、git diff --check。
- 收益分「本机测量」与「历史日志估算」两栏列，不混为一谈。

## 延伸与遗留
- 待定：轮询间隔 2s → 3s（可再省约 1/3 的 running 请求，换最多 1s 灯态延迟）
- 未动：面板冷启动 p50 4.8s（最大用户可见问题，需先补分段计时）
- 未查：已有宿主面板往返 17s 级慢，怀疑排在执行中回合之后

## 资源
- 本机日志：~/Library/Logs/mica —— JSONL，按日期分文件，长期更新
- 临时分析脚本曾放在 temp/log-review-1218.UrCviF/（已删，需要可重建）
（均为本机资源，不上传。换机器打开时路径可能失效。）
