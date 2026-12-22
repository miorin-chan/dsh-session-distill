# AGENTS.local

本文件补充 [AGENTS.md](AGENTS.md)，记录 `dsh-session-distill` 的文档分工、验证命令与构建约定。

## 文档分工

- 产品设计入口：[DESIGN.md](DESIGN.md)（中文）。
- 使用说明：[README.md](README.md)（英文）与 [README.zh.md](README.zh.md)（中文）。
- 文档索引：[docs/README.md](docs/README.md)。
- 详情页短文：`docs/DETAIL.md`（英文）与 `docs/DETAIL.zh.md`（中文），其余语言回退到英文。
- 版本日志：[CHANGELOG.md](CHANGELOG.md)。

## 开发与校验

- 本插件为 TypeScript DSH Web bundle，运行依赖为零；
  所有 `@deepseek-ai/*` 依赖仅作为 `devDependencies` 用于类型检查与测试。
- 构建与全量检查：

  ```sh
  npm run build
  DSH_INSTALL_DIR="/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh" \
    DSH_NODE_EXECUTABLE="/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" \
    npm run check
  ```

- `scripts/build.mjs` 将 `src/host/index.ts` 构建为 `index.js`，`src/client/index.tsx` 构建为 `client.js`，
  `src/lib/*.ts` 逐模块编译到 `lib/*.js`。
- 所有用户可见文案必须在 `src/client/locales.ts` 和 `locale/*.json` 中保持 8 种语言（`en zh ja de es fr pt ru`）
  键集合一致。
- Markdown 重排使用 `docs/scripts/reflow md <path>`；提交前由 `prek` 自动检查。
