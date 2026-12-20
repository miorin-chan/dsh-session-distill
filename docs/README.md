# 文档索引

- [产品设计](../DESIGN.md) — 问题定义、三档提取规则、边界与成功标准。
- [使用说明（中文）](../README.zh.md) · [English README](../README.md)
- [版本日志](../CHANGELOG.md)
- [开发与校验约定](../AGENTS.local.md)

## 模块结构

- `src/lib/distill-protocol.ts` — 前后端共享的路由常量、类型与纯 TypeScript 请求校验。
- `src/lib/distill-engine.ts` — `surfaceOp` 回放、轮次分析、三档 token 估算与 V4 合法事件构造。
- `src/lib/distill-host.ts` — `GET /api/dsh-session-distill/preview` 与 `POST /api/dsh-session-distill/create`
  路由处理器。
- `src/host/index.ts` — 宿主服务注入与路由注册。
- `src/client/locales.ts` — 八语界面文案。
- `src/client/commands.ts` — `/distill` 客户端动作命令注册。
- `src/client/distill-modal.tsx` — 原生预览与导出弹窗。
- `src/client/index.tsx` — `conversation.chat.assistant-actions` 按钮、命令与弹窗宿主挂载。
