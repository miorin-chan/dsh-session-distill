# 产品设计

本文定义预期体验与验收标准。实现说明和已执行的验证从[项目文档索引](docs/README.md)查阅。

## 要解决的问题

长对话在多轮排查后往往积累大量文件读取与成功命令输出。
现有三种衔接方式各有空白：原生 `Fork` 全量照搬工具噪音；「引用到新对话」只保留会话标题引用而不继承多轮角色与工具结构；
内置 `/compact` 调用 LLM 生成自然语言摘要，无法按档位确定性预览对比。

与此同时，当外部 ACP 会话采用实时无损落盘并复用原生界面时，用户不需要在开聊前猜测后续需要保留多少细节。
「会话提炼」提供从任一 DSH 原生会话到新 DSH 原生会话的确定性、零 LLM 调用结构化转换，既服务于普通 DSH 长会话，
也服务于运行中或已归档的 ACP 原生会话。

## 目标体验与边界

### 入口、平滑缩放动效与整窗原生预览

- **回复下方操作栏**：在每条已完成助手回复下方（`conversation.chat.assistant-actions`，
  紧邻 **Fork** 与 **引用到新对话**）提供 **提炼** 图标按钮。
  点击后从按钮所在位置展开覆盖整个会话窗口（`mainPanel`，保留左侧栏与右栏可见）的原生预览视图，并默认以该轮为切点。
- **图标视觉约定**：操作栏、`/distill` 命令与插件图标（`icon.svg`）均与[引用到新对话](../dsh-session-mention/DESIGN.md)
  （`@miorin/dsh-session-mention`）采用同一套相似设计。
  两者共用原生分支的线宽与靠右下放置的缩小分支以传达「开启新会话」，
  并在左上角放约 8 × 6 像素（16 像素默认尺寸下）的实心识别标记——引用用开引号，
  提炼用斜口漏斗——与分支横线和斜线均留出至少 2 像素的透明空隙。
  插件图标（36 像素 `icon.svg`）采用同构透明底配色；后续调整任一方的分支比例、间距或配色时应同步对照另一方。
- **输入框斜杠命令**：提供 `/distill` 客户端动作命令（八语本地化，可按语言标题或 `distill` 搜索），
  从当前主输入卡片位置向上展开同一个整窗原生预览视图，默认以最新已完成轮次为切点。
  会话尚无已完成轮次时在视图内给出提示，不把 `/distill` 当普通消息发出。
- **整窗原生界面与动效**：
  - 仅使用以触发元素中心为原点的单一非线性等比缩放动效（`transform: scale(...)`，
    展开 `280ms cubic-bezier(0.32, 0.72, 0, 1)`，收起 `200ms cubic-bezier(0.4, 0, 1, 1)`），不叠加 `clip-path`、
    透明度渐变或内层视差位移；展开收稳后清除 `transform`，返回、取消或按 `Escape` 时沿原路径平滑缩回 `0` 后立即卸载，
    不留收拢后残留效果；遵循 `prefers-reduced-motion: reduce`。
  - 顶部保留原生风格标题栏：返回按钮、可原地编辑的新会话标题（手动修改前随档位联动，
    默认 `<原标题> · <档位>`）与只读预览状态标记。
    在 macOS 折叠侧栏状态下，展开左侧栏按钮仍保持可点击。
  - 中部直接复用 DSH 原生 `SessionProvider` 与 `conversation.content`（`embedded`），
    基于仅驻留内存、永不落盘且不出现在侧栏的临时 `Session`（`origin: 'side'`）真实渲染消息、
    问答气泡、计划卡片、工具卡片、失败终端退出码与待办面板。
    预览视图为只读，隐藏发送框与 Fork/回退/提炼等改写按钮，保留滚动、
    左侧会话进度跳转（即使被第三方框架插件包装也通过宿主重入边界保持可用）、正文与问答复制、代码复制、
    展开工具详情、计划与文件预览。
  - 底部浮动卡片与原生输入卡片尺寸、材质一致，常驻在 `SessionProvider` 外侧以避免切换时闪动或丢失焦点：
    提供三档 `SegmentedControl`（**骨架** / **摘要** / **详细**）、截至轮次 `Menu`（`1..N`）、
    **显示已省去项** 切换按钮、（存在手工改动时显示的）**重置** 按钮、
    （当源会话包含压缩记录时显示的）**沿用历史压缩摘要**原生 `Checkbox` 选项、
    实时估算 token 节省量与工具保留/折叠计数，以及 **取消** 与 **创建新会话** 按钮。
  - **对话内就地选择轮次与条目**：始终保持单一全宽原生 `ChatView`，不另设平行侧栏。
    悬停或聚焦任意消息、思考过程、工具卡片或每轮首行时，在行内右上角浮现轻量的保留/省去胶囊按钮，
    可直接跳过任意已完成轮次或单独切换输入、思考、工具与助手回复。
    点击 **显示已省去项** 后只挂载一次全量候选会话，常驻显示各行保留/省去胶囊按钮并在原地以淡化显示已省去或已折叠条目：
    切换档位、轮次与条目时即时刷新状态与 token 估算，不重挂载预览会话也不丢失滚动位置。
    切换详略档位时未手工覆盖的条目随档位默认同步更新，已手工覆盖的条目保持不变直至重置。

### 三档结构化提取规则

所有档位均保留源会话原样不动，在同一工作区创建全新的 V4 合法原生 `Session`（`session-<uuid>`），
并在第 1 轮第 1 步首节点放置空 `system/message` 以保留后续 `/compact` 的 `protectedHead`。
提炼过程严格尊重 DSH 原生结构：

- **上下文语义保留（方案 A）**：保留下来的 `user/message` 原样保留完整 `source` 元数据，
  绝不改写为 `{ kind: 'user' }`（仅对遗留 V3 `plugin` 包装提升为 `plugin:<name>`）。
  自动重建的环境快照与目录（`form: 'snapshot'`、`form: 'catalog'`、
  baseline `agent-instructions` 及空 `retry`）在全三档剥离。
  若某轮过滤后无任何输入消息但存在非环境快照输入（如仅由 `notice` 唤醒），则按原 `source` 保留首个唤醒触发器。
- **轮内保序、多步与多模态**：按源轮次内真实因果顺序重建，每次在助手输出后出现新保留输入时切分因果段；
  每个发射的 `assistant/message` 独占一个递增步骤（`step = 1, 2, ...`）以匹配原生 `ChatView` 的单步渲染约定。
  保留 `user/message`、`assistant/message`、`tool/result` 中的多模态块（如 `image`）并重放 `image/offload` 标记；
  保留工具对应的 `deliverables/presented`（沿用原 `callId`，冲突时兜底重分配），
  并在 `assistant/message` 内容被改动时剥离失效的 `replayState`。
- **用户互动与 PTC 子调用保留**：`ask_user_question`、`request_user_input`、`exit_plan_mode` 属于用户互动工具，
  无论原生调用还是 PTC 内的 `tool/ptc-dispatch-start` / `tool/ptc-dispatch`，
  在全三档均完整保留且不截断问答 JSON 与计划 Markdown，
  以确保预览与新会话均能原生渲染 `QuestionReplyBubble` 与 `PlanCard`；
  当父级 `run_code` 被保留时沿用未冲突的原 ID 重放 PTC 子调用，
  当父级 `run_code` 被折叠或舍弃时将其中已结清的交互子调用提升为独立 V4 工具三元组。
  沿用原 `callId` / `subCallId` 使超时问答对应的后续 `user-question-reply` 自然对齐，
  并对已保留助手回复对应的 `action-cards/decision` 保留或重映射 `cardId`。
- **会话状态延续**：截至切点继承最新 `agent-preset/selected`、`model/selection`、
  `workspace-root/change`（含遗留 `working-directory/change` 提升）、有效 `plan/mode`、
  `permission/preset`、`sandbox/mode`、`approval/policy` 与非空 `todo/write`（显式清空会覆盖旧待办），
  并按原始时序完整保留 `goal/change` 事件链。
  不携带传输层或运行时内部记录（`request/header`、`request/context`、`developer/message`、`assistant/attempt`、
  `llm/retry*`、`hook/*`、`agent/inbox/spliced`、`compaction/*`、`command/*`）。
- **手动覆盖下的 V4 保真**：被跳过或所有条目均已取消勾选的轮次不产生空轮，
  其位于最后一个保留轮次之前的 `goal/change` 仍按时序延续至下一保留轮次之前，
  最终会话状态以最后一个保留轮次切点为准，输出轮次重新紧密编号为 `1..K`。
  保留轮次内若手工取消全部输入消息则补单条 `[已省略本轮输入]` 占位，
  若手工取消全部助手回复与工具则补单条 `[已省略本轮回复]` 占位；手工取消父级 `run_code` 时不提升其内部交互子调用，
  手工保留时内联重放且不重复提升；全部轮次与条目均被取消时禁用创建并提示空选择，拒绝挂载或写入空会话。

| 档位 | 保留内容 | 舍弃或裁剪 |
| --- | --- | --- |
| 骨架（`outline`） | `user`、`goal`、`recall`（`session-reference`）、`relay`、`user-question-reply`、`user-approval`、`compact-checkpoint`；用户互动工具（`ask_user_question`、`request_user_input`、`exit_plan_mode`，含 PTC 提升）完整三元组与 `action-cards/decision`；各段回复与媒体块（无回复时补单行注记）；非空最新 `todo/write` | 环境快照/目录、`instructions`、第三方扩展上下文、`notice`、全部思考过程与非交互工具调用 |
| 摘要（`summary`，默认） | 在骨架基础上保留非 baseline `instructions`（含 `skill-invocation`）及未知第三方上下文；失败/异常工具完整 V4 三元组（输出 ≤ 2400 字符，保留 `\n[exit code: N]`、多模态、PTC 子调用与对应交付物）、常规非交互工具单行摘要 | 环境快照/目录、`notice`、思考过程与常规非交互工具冗长载荷 |
| 详细（`detailed`） | 在摘要基础上保留 `notice`、裁剪后的思考过程（每轮预算 ≤ 1200 字符）、全部已结清工具 V4 三元组（用户互动工具不截断；常规 ≤ 2400 字符、异常 ≤ 6000 字符，`meta.lines` ≤ 40 行，保留 `\n[exit code: N]`、多模态、PTC 子调用与对应交付物） | 环境快照/目录、超长常规输出与大段思考 |

源会话若包含 `surfaceOp` 替换记录，提供两种历史处理模式：

- **默认（按原会话全量轮次，`historyMode: 'transcript'`）**：以 `append` 源事件重建全部已完成轮次，
  仅应用单节点 `tool/result` 裁剪（含空闲压缩恢复阶段产生的裁剪）与 `image/offload` 标记，
  忽略跨轮 `compact-checkpoint` 区间替换，从而在已触发自动压缩或 `/compact` 的长会话中仍完整保留各轮用户提问气泡与互动，
  并交由三档做确定性重新提炼。
- **可选（沿用历史压缩摘要，`historyMode: 'compacted'`）**：
  仅当源会话存在 `compact-checkpoint` 替换记录时在底部控制卡片提供切换选项。
  开启后按 `surfaceOp` 折叠顺序沿用压缩摘要并跳过已被完全屏蔽的旧轮次（保留其状态与 `goal/change` 链）；
  同时保留空闲手动 `/compact` 产生的 `compact-checkpoint`（挂接到下一轮开头或作为独立摘要轮），
  并在轮内自动压缩屏蔽了当轮开头 `user/message` 时按原时序保留该用户提问气泡，避免界面缺失用户发言。

### 边界与不做的事

- 预览阶段仅创建带 8 槽位轮换上限的内存临时会话，不写入会话日志，不挂接工作区，不进入侧栏与全文搜索，
  也不允许对预览会话再次执行提炼。
- 不修改源会话日志，不执行原位上下文压缩，不调用 LLM。
- 拒绝子代理会话（`origin === 'subagent'`）、预览会话、不存在的会话与尚无已完成轮次的会话。
- 正在进行中的尾部未结清轮次不进入可选切点与导出内容。
- 在兼容只读归档查看器的场景下，仍可基于 `sessionQuery.observeSession` 读取源历史并导出到同一工作区的新活跃会话。

## 成功标准

| 场景 | 可观察结果 |
| --- | --- |
| 整窗展开与原生渲染 | 点击 **提炼** 或执行 `/distill` 后从触发位置展开并精确覆盖整个会话窗口（左侧栏仍可见），中部由原生 `ChatView` 真实渲染各档位用户气泡、问答气泡、计划卡片、失败退出码卡片与折叠摘要；左侧会话进度可正常点击跳转且正文复制可用；临时预览会话不会泄漏到侧栏，关闭或确认后立即释放。 |
| 三档单调性 | 对同一源会话、历史模式与切点，估算 token 满足 `骨架 ≤ 摘要 ≤ 详细 ≤ 源会话`，且工具数与失败数统计准确。 |
| 语义保真与互动保留 | `<system-reminder>` 环境快照与目录不会出现在提炼结果或伪装为用户发言；`ask_user_question`、`request_user_input`、`exit_plan_mode`（含原生与 PTC）及 `action-cards/decision` 在全三档均完整保留并原生渲染；保留的 `session-reference`、`skill-invocation`、`compact-checkpoint`、`relay`、`notice`、`user-question-reply` 等原样保留 `source` 并保持 `callId` 对齐。 |
| 历史压缩双模式 | 已压缩长会话默认按 `transcript` 模式保留全部已完成轮次的用户提问与互动；勾选 **沿用历史压缩摘要**（`compacted` 模式）后按压缩摘要折叠旧轮次，同时保留空闲 `/compact` 摘要与当轮被屏蔽的用户提问气泡。 |
| 时序、多模态与状态延续 | 轮内中途插话与后续工具保持先后顺序且每步至多一条 `assistant/message`；多模态块与 `image/offload` 标记、对应工具的 `deliverables/presented`、最新 `workspace-root/change`/`plan/mode`/权限/待办（含清空）及完整 `goal/change` 链均正确延续至切点；被完全屏蔽的旧轮次不产生空轮。 |
| V4 合法性与原生渲染 | 导出的新会话通过 V4 生命周期校验（工具三元组配对、`system/message` 头节点、`session/title` `messageSeqs: []`）；保留的失败命令正确渲染非零退出码卡片。 |
| ACP 与普通会话通用 | 在托管中的 ACP 会话第 1 轮回复旁点击提炼，创建出的新原生会话保留失败命令与待办、移除冗长读取载荷且不含后续轮次；原 ACP 会话保持不变。 |
| 新会话续聊 | 在提炼后的新会话发送下一轮消息时，发给模型的历史包含保留的用户消息、摘要与失败输出，不包含已舍弃的冗长工具载荷。 |
| `/distill` 命令 | 在输入框输入 `/distill` 或本地化标题可检索到同一项；回车展开整窗预览且不向模型发送普通消息；停用插件后命令与按钮一并移除。 |
| 手动选择轮次与条目 | 始终保持全宽原生预览；悬停或聚焦对话行可直接切换所在轮次及单个输入、思考、工具与助手回复；开启 **显示已省去项** 后淡化显示全部候选条目，原地切换不重挂载预览或丢失滚动位置；切换档位保留手工覆盖，**重置** 恢复当前档位默认，全部取消时禁用创建。 |
| 拒绝路径 | 非法参数、非法条目选择、预览会话、缺失会话、子代理会话、空会话和空选择均返回明确的本地化错误或状态码，不创建半成品会话。 |
