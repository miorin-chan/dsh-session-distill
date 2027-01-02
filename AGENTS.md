# Agent Guidelines

Bundle-specific rules for `dsh-session-distill`, supplementing the enclosing workspace `AGENTS.md`,
`AGENTS.local.md`, `plugins/AGENTS.md`, and `.agents/skills/`.

## Documentation and locales

- Keep `README.md` (English) and `README.zh.md` (Chinese) for users; read [DESIGN.md](DESIGN.md) (Chinese)
  before changing product behavior, and index other documents in [docs/README.md](docs/README.md).
- The plugin page text is in `docs/DETAIL.md` (English) and `docs/DETAIL.zh.md` (Chinese);
  other locales fall back to English.
- Keep the same keys for all eight locales (`en`, `zh`, `ja`, `de`, `es`, `fr`, `pt`,
  `ru`) in `src/client/locales.ts` and `locale/*.json`.

## Build and check

- This TypeScript bundle has no runtime dependencies; every `@deepseek-ai/*` package is a `devDependency`
  for type checking and tests.
- `scripts/build.mjs` builds `src/host/index.ts` into `index.js` and `src/client/index.tsx` into `client.js`,
  and compiles `src/lib/*.ts` file by file into `lib/*.js`.
- Build and run the full check with:

  ```sh
  pnpm run build
  DSH_INSTALL_DIR="/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh" \
    DSH_NODE_EXECUTABLE="/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" \
    pnpm run check
  ```

- Format edited Markdown with `docs/scripts/reflow md <path>`; `prek` checks it at commit time.
