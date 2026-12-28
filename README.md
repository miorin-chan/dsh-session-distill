# Session distill

[简体中文](README.zh.md)

Distill any DSH native conversation (ordinary, ACP-backed, or archived) up to a chosen completed turn into a structured,
V4-valid new session in the same workspace — deterministically, with zero LLM calls, leaving the original untouched.

## Features

- **Full-window native preview**: clicking **Distill** (or running `/distill`)
  smoothly expands a read-only native `ChatView` preview across the entire session window (keeping the sidebar visible),
  backed by an ephemeral in-memory `Session` that never touches disk or appears in the sidebar.
- **Three structural tiers with full user interactions**: **Outline** (core human/recall/relay/checkpoint turns,
  interactive user questions and plan reviews, replies, latest plan), **Summary** (default;
  adds non-baseline instructions, custom plugin context, failing tools, and routine-tool digests),
  and **Detailed** (adds notices, trimmed reasoning, and all settled tools with bounded outputs).
  Native and PTC `ask_user_question`, `request_user_input`, and `exit_plan_mode` interactions survive all three tiers;
  compacted sessions default to full original turns with an opt-in toggle to reuse historical compaction summaries.
  Auto-regenerated environment snapshots and catalogs are stripped across all tiers
  while kept messages preserve their original `source`, chronological step order, multimodal blocks,
  and `image/offload` markers.
- **Live controls without flicker**: switch tiers, adjust the turn cutpoint, hover any rendered message,
  reasoning block, or tool row to keep or omit individual turns and items inline
  (with **Show omitted** dimming excluded rows in place without losing scroll position), edit the new chat title inline
  in the header, and compare live token estimates inside a native bottom control card outside the previewed transcript.
- **Source preserved**: the original session is never mutated; the distilled session carries forward `cwd`,
  `agentPreset`, `model/selection`, `workspace-root/change`, `plan/mode`, permission state,
  and the `goal/change` chain in the same workspace.

## Documentation

- [Product design](DESIGN.md)
- [Documentation index](docs/README.md)
- [Changelog](CHANGELOG.md)
