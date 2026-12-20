# Changelog

## 0.1.0

- Initial release: deterministic, LLM-free `DSH Session → DSH Session` distillation across **Outline**,
  **Summary**, and **Detailed** tiers with turn cutpoint selection and live token-savings preview.
- Adds the **Distill** action beside Fork under completed assistant replies and the localized `/distill` slash command.
- Emits strictly V4-valid native `Session` logs (protected `system/message` head, paired tool triples,
  preserved bash `[exit code: N]` suffixes, normalized `todo/write`, inherited `cwd`/`agentPreset`/`model/selection`,
  and workspace attachment) while leaving the source session untouched.
