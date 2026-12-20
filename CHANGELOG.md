# Changelog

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
