# Changelog

## 0.1.4 — 2026-12-30

- Support DSH 0.4.1 and align the installation range and build dependencies with this release line.

## 0.1.3 — 2026-12-29

- Simplify session catalog sync, tool labeling, and segment digest logic.
- Fix preview session race and summary tool rendering.
- Fix inline item toggle mounting and reveal pills when showing omitted.
- Reuse portal, media, and style helpers from dsh-client-micro-ui.
- Guard row-control hover and pair round corner-shape.
- Fuse item selection into preview conversation and simplify engine.
- Select turns and items to keep when distilling.

## 0.1.2 — 2026-12-28

- Use the shared HTTP bridge to preview distilled conversations and create sessions.
- Minify the client bundle and generate a source map for debugging.

## 0.1.1

- Support the DSH 0.4.0 release line.
- Show the back arrow in the preview header at full size; the host button style used to squeeze it to half its width.
- Switch Session distill on and off in Atlas Profile, or choose it with the preset **Carry context over**.

## 0.1.0

- Initial release: deterministic, LLM-free `DSH Session → DSH Session` distillation across **Outline**,
  **Summary**, and **Detailed** tiers with turn cutpoint selection and live token-savings preview.
- Replaces the compact modal list with a full-session-window smooth scale transition powered
  by an ephemeral in-memory `Session` (`origin: 'side'`, bounded 8-slot pool) rendered
  through DSH's native `SessionProvider` and embedded `ChatView`, paired with an inline-editable header title
  and a native bottom control card.
- Adds the **Distill** action beside Fork under completed assistant replies and the localized `/distill` slash command.
- Emits strictly V4-valid native `Session` logs (protected `system/message` head, paired tool triples,
  preserved bash `[exit code: N]` suffixes, normalized `todo/write` with clear support,
  preserved `user/message` `source` semantics under Plan A tiering, chronological single-assistant-per-step ordering,
  multimodal blocks with `image/offload` replay, matching `deliverables/presented`, durable session state
  and `goal/change` continuation, and workspace attachment) while leaving the source session untouched.
- Preserves interactive user questions and plan reviews (`ask_user_question`,
  `request_user_input`, `exit_plan_mode`, both native and PTC `tool/ptc-dispatch*`),
  aligned late `user-question-reply` IDs (by preserving non-colliding source `callId` / `subCallId`),
  and `action-cards/decision` records across all three tiers without truncating Q&A JSON or plan Markdown,
  while sharing single-pass preview analysis and tuple generation in `GET /preview`.
- Defaults compacted sessions to full append-origin transcript distillation (`historyMode: 'transcript'`)
  with an opt-in native checkbox (`historyMode: 'compacted'`) to reuse compaction summaries
  while preserving idle `/compact` checkpoints and rescuing mid-turn shadowed user prompts.
- Shares the read-only conversation DOM guard and complementary `@scope` CSS with `@miorin/dsh-archived-session-viewer`
  via `@miorin/dsh-readonly-conversation` (`composer: 'hidden'`, copy-only, document capture-phase mounting while open),
  preserving host HOC/factory re-entry boundaries for the left `TurnNavigator` rail, message Copy, question-reply copy,
  plan cards, deliverables, and `TodoPanel` while blocking mutating built-in and third-party controls.
