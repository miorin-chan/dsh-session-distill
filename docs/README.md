# 文档索引

- [产品设计](../DESIGN.md) — 问题定义、整窗原生预览、三档提取规则、边界与成功标准。
- [使用说明（中文）](../README.zh.md) · [English README](../README.md)
- [版本日志](../CHANGELOG.md)
- [开发与校验约定](../AGENTS.md)

## 模块结构

- `src/lib/distill-protocol.ts` — 前后端共享的路由常量、预览会话 ID 池工具、类型与纯 TypeScript 请求校验。
- `src/lib/distill-engine.ts` — `surfaceOp` 回放、轮次分析、三档 token 估算与 V4 合法事件构造。
- `src/lib/distill-host.ts` — `GET /api/dsh-session-distill/preview`、`POST /api/dsh-session-distill/preview-session`
  与 `POST /api/dsh-session-distill/create` 路由处理器及 8 槽位内存临时会话池。
- `src/host/index.ts` — 宿主服务注入、路由注册与针对临时预览会话的 `agent/pre-step` 拦截。
- `src/client/locales.ts` — 八语界面文案。
- `src/client/commands.ts` — `/distill` 客户端动作命令注册。
- `src/client/controls.ts` — 基于 `@miorin/dsh-readonly-conversation` 的嵌入式预览只读守卫配置（仅复制、
  隐藏原生输入区、文档级捕获）与舞台 `Escape` 弹层判定。
- `src/client/distill-outline.tsx` — 按需展开的两级轮次与条目勾选大纲栏。
- `src/client/distill-stage.tsx` — 覆盖会话窗口的平滑缩放预览舞台、原生 `ChatView` 挂载与底部控制卡片。
- `src/client/index.tsx` — `conversation.chat.assistant-actions` 按钮、命令、`shell.overlay` 宿主与样式注册。
