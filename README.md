# Session distill

[简体中文](README.zh.md)

Distill any DSH native conversation (ordinary, ACP-backed, or archived) up to a chosen completed turn into a structured,
V4-valid new session in the same workspace — deterministically, with zero LLM calls, leaving the original untouched.

## Features

- **Three structural tiers**: **Outline** (prompts, final replies, latest plan),
  **Summary** (default; adds failing tools and a concise digest of routine tools),
  and **Detailed** (trimmed reasoning and all settled tools with bounded outputs).
- **Two entry points**: click **Distill** under any completed assistant reply to pre-select that turn,
  or run `/distill` in the composer to open the preview from the latest completed turn.
- **Interactive preview**: compare live token estimates across tiers, adjust the turn cutpoint,
  edit the new chat title, and inspect every kept turn before creating the session.
- **Source preserved**: the original session is never mutated, and the distilled session inherits `cwd`,
  `agentPreset`, and the latest model selection in the same workspace.

## Requirements

- DeepSeek Harness `>=0.3.0-rc.4 <0.3.1-0` (Web or Desktop).

## Documentation

- [Product design](DESIGN.md)
- [Documentation index](docs/README.md)
- [Changelog](CHANGELOG.md)
