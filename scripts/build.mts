/**
 * Build this plugin's Host and Client halves from TypeScript sources.
 *
 *   src/host/index.ts          → index.js             ESM for the Host process
 *   src/client/index.ts(x)     → client.js            minified classic script for the Web module loader
 *                                client.js.map        its source map
 *   src/client/panel-chunk.*   → client.panel.js      optional lazy chunk (or `dsh.build.lazyChunk` / `extraLazyChunks`)
 *                                client.panel.js.map  its source map
 *   src/lib/**\/*.ts           → lib/**\/*.js         private Host modules, when src/lib/ exists
 *   src/client/**\/*.ts        → lib/client/**\/*.js  optional Node test mirror (`dsh.build.clientMirror`)
 *
 * DSH serves classic scripts per plugin; its module loader runs each wrapper factory
 * lazily and provides `react` and the seeded platform modules from the shell's frozen
 * table. Everything else is inlined, so Client artifacts stay self-contained apart from
 * those externals.
 *
 * Optional `package.json#dsh.build` fields extend the defaults declaratively:
 *   clientExternal       extra Client externals appended to DEFAULT_CLIENT_EXTERNAL
 *   hostExternal         extra Host externals appended to ['node:*']
 *   clientTarget         esbuild target for Client builds (default 'es2022' with clientStylesGlobal, else 'es2020')
 *   clientLoader         esbuild loader map for Client builds
 *   clientAlias          esbuild alias map for Client builds (`"package:<spec>"` resolves the package directory)
 *   clientStylesGlobal   two-pass unminified CSS-module bundle injected as `const <global> = "...";`
 *   lazyChunk            `{ entry, file?, global? }` for fixed-point shared-module chunk splitting
 *   extraLazyChunks      `{ entry, file, global }[]` additional lazy chunks sharing the same client map
 *   bundledLib           `src/lib/` relative `.ts` paths bundled instead of compiled standalone
 *   externalRelativeLib  keep relative imports originating directly in `src/lib/` external for `bundledLib`
 *   extraHostBundles     `{ entry, file }[]` extra bundled Node ESM artifacts
 *   clientMirror         `{ bundled?: string[] }` emitting `src/client/**\/*.ts` (excluding `.d.ts`/`.tsx`) to `lib/client/`
 *
 * Usage:
 *   node scripts/build.mjs           write every artifact
 *   node scripts/build.mjs --check   fail when an artifact is missing, stale, or obsolete
 *
 * esbuild is a development dependency. Git ignores the generated artifacts.
 * `--check` catches missing, stale, or obsolete local output.
 */

import type { BuildOptions, BuildResult, Loader, Metafile, OutputFile, Plugin } from 'esbuild'
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { mkdir, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

type EsbuildApi = typeof import('esbuild')
type Build = EsbuildApi['build']
type Bundle = BuildResult<{ metafile: true, write: false }>

export interface LazyChunkTarget {
  /** Source module of the lazy chunk (e.g. `src/client/panel-chunk.tsx`). */
  readonly entry: string
  /** File name of the lazy chunk written beside `outfile` (e.g. `client.panel.js`). */
  readonly file: string
  /** Global identifier injected into the root client entry (e.g. `__DSH_LOAD_PANEL__`). */
  readonly global: string
}

export interface ClientBaseSource {
  /** Package name, which DSH uses as the module id. */
  readonly id: string
  /** Source module of the main client script (e.g. `client.js`). */
  readonly entry: string
  /** Absolute path of the main client script. */
  readonly outfile: string
}

export interface SingleChunkClientSource extends ClientBaseSource {
  /** Source module of the lazy chunk (e.g. `client.panel.js`). */
  readonly panel: string
  /** File name of the lazy chunk written beside `outfile` (default `client.panel.js`). */
  readonly chunkFile?: string
  /** Global identifier injected into the root client entry (default `__DSH_LOAD_PANEL__`). */
  readonly globalName?: string
  readonly chunks?: never
}

export interface MultiChunkClientSource extends ClientBaseSource {
  /** Lazy chunks written beside `outfile`, each exposed through its global loader. */
  readonly chunks: readonly LazyChunkTarget[]
  readonly panel?: never
  readonly chunkFile?: never
  readonly globalName?: never
}

export type ClientSource = SingleChunkClientSource | MultiChunkClientSource

export interface LazyChunkConfig {
  readonly entry: string
  readonly file?: string
  readonly global?: string
}

export interface ExtraLazyChunkConfig {
  readonly entry: string
  readonly file: string
  readonly global: string
}

export interface ExtraHostBundleConfig {
  readonly entry: string
  readonly file: string
}

export interface ClientMirrorConfig {
  readonly bundled?: readonly string[]
}

export interface DshBuildConfig {
  readonly clientExternal?: readonly string[]
  readonly hostExternal?: readonly string[]
  readonly clientTarget?: string
  readonly clientLoader?: Record<string, Loader>
  readonly clientAlias?: Record<string, string>
  readonly clientStylesGlobal?: string
  readonly lazyChunk?: LazyChunkConfig
  readonly extraLazyChunks?: readonly ExtraLazyChunkConfig[]
  readonly bundledLib?: readonly string[]
  readonly externalRelativeLib?: boolean
  readonly extraHostBundles?: readonly ExtraHostBundleConfig[]
  readonly clientMirror?: ClientMirrorConfig
}

export interface BuildPluginOptions {
  readonly check?: boolean
}

export interface BuildArtifact {
  readonly file: string
  readonly content: string
}

export interface BuildPluginResult {
  readonly stale: boolean
  readonly targets: readonly BuildArtifact[]
  readonly obsolete: readonly string[]
}

interface PackageManifest {
  readonly name: string
  readonly exports?: Record<string, unknown>
  readonly dsh?: {
    readonly build?: DshBuildConfig
  }
}

/** Packages the Web shell seeds into its module table; every other import is bundled. */
const DEFAULT_CLIENT_EXTERNAL = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-primitives',
]

const DEFAULT_HOST_EXTERNAL = ['node:*']
const DEFAULT_CHUNK_FILE = 'client.panel.js'
const DEFAULT_CHUNK_GLOBAL = '__DSH_LOAD_PANEL__'
const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/
const CHUNK_REF_RE = /^\d+\..+$/

/** Namespace of the virtual modules generated for lazy chunk splitting. */
const LINK = 'dsh-client'

/** `src/host` imports `../lib/<name>.js`; the built `index.js` imports `./lib/<name>.js`. */
const HOST_MODULE_IMPORT = /^\.\.\/lib\/(.+\.js)$/

/** Keep the Host entry's private-module imports pointing at the built `lib/` modules. */
const hostModules: Plugin = {
  name: 'host-modules',
  setup(context) {
    context.onResolve({ filter: HOST_MODULE_IMPORT }, (args) => ({
      path: args.path.replace(HOST_MODULE_IMPORT, './lib/$1'),
      external: true,
    }))
  },
}

/** Inline `*.css?inline` imports as raw text across every Client build mode. */
const inlineCssPlugin: Plugin = {
  name: 'dsh-css-inline',
  setup(context) {
    context.onResolve({ filter: /\.css\?inline$/ }, (args) => ({
      path: resolve(args.resolveDir, args.path.slice(0, -'?inline'.length)),
      namespace: 'dsh-css-inline',
    }))
    context.onLoad({ filter: /.*/, namespace: 'dsh-css-inline' }, async (args) => ({
      contents: await readFile(args.path, 'utf8'),
      loader: 'text',
      watchFiles: [args.path],
    }))
  },
}

function isModuleNotFoundError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'MODULE_NOT_FOUND'
}

/** Resolve esbuild from the target plugin root first, falling back to this script's resolution context. */
function loadEsbuild(root: string): EsbuildApi {
  try {
    return createRequire(resolve(root, 'package.json'))('esbuild') as EsbuildApi
  } catch (error) {
    if (!isModuleNotFoundError(error)) throw error
    return createRequire(import.meta.url)('esbuild') as EsbuildApi
  }
}

function toRelPosix(root: string, filePath: string): string {
  return relative(root, filePath).split(sep).join('/')
}

function assertIdentifier(name: string, label: string): void {
  if (!IDENTIFIER_RE.test(name)) {
    throw new Error(`Invalid JS identifier for ${label}: ${JSON.stringify(name)}`)
  }
}

function assertChunkFileName(name: string): void {
  if (name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    throw new Error(`Invalid lazy chunk file name: ${JSON.stringify(name)}`)
  }
}

/**
 * Verify every external import in a Client metafile belongs to `allowed`.
 * Only the lazy chunk allows synthetic shared-module references matching `/^\d+\..+$/`.
 */
function assertAllowedClientExternals(
  metafile: Metafile,
  allowed: readonly string[],
  allowChunkRefs = false,
): void {
  const allowedSet = new Set(allowed)
  for (const output of Object.values(metafile.outputs)) {
    for (const item of output.imports) {
      if (!item.external) continue
      if (allowChunkRefs && CHUNK_REF_RE.test(item.path)) continue
      if (!allowedSet.has(item.path)) {
        throw new Error(`Unexpected Client import: ${item.path}`)
      }
    }
  }
}

/**
 * DSH's module-loader envelope around a single-file Client bundle. esbuild writes both
 * parts itself, so the source map counts their lines.
 */
function clientEnvelope(pkgName: string, stylesDecl?: { readonly global: string, readonly css: string }) {
  const stylesLine = stylesDecl === undefined
    ? ''
    : `\n    const ${stylesDecl.global} = ${JSON.stringify(stylesDecl.css)};`
  return {
    banner: `/**
 * ${pkgName} browser half. Generated by scripts/build.mjs from src/client/;
 * do not edit by hand. React and the seeded platform modules come from the
 * host module table.
 */
window.__ModuleLoader__.load({
  id: '${pkgName}',
  factory(require) {
    var module = { exports: {} };
    var exports = module.exports;${stylesLine}`,
    footer: `    return module.exports;
  },
});`,
  }
}

/** Resolve `"package:<spec>"` client aliases to the target package directory. */
function resolveClientAlias(
  aliases: Record<string, string> | undefined,
  pluginRequire: NodeRequire,
): Record<string, string> | undefined {
  if (aliases === undefined) return undefined
  return Object.fromEntries(
    Object.entries(aliases).map(([key, value]) => [
      key,
      value.startsWith('package:')
        ? dirname(pluginRequire.resolve(`${value.slice('package:'.length)}/package.json`))
        : value,
    ]),
  )
}

/** The first existing entry among `candidates`, resolved from `root`. */
function entryOf(root: string, candidates: readonly string[]): string | undefined {
  return candidates.map((name) => resolve(root, name)).find((path) => existsSync(path))
}

/** Only walk real directories, rejecting symlinks and special files anywhere under `dir`. */
async function filesIn(root: string, dir: string): Promise<string[]> {
  const dirPath = resolve(root, dir)
  const rootStats = lstatSync(dirPath, { throwIfNoEntry: false })
  if (!rootStats) return []
  if (!rootStats.isDirectory()) throw new Error(`Expected a real directory at ${dir}`)
  const found: string[] = []
  async function walk(prefix: string): Promise<void> {
    const entries = await readdir(resolve(dirPath, prefix), { withFileTypes: true })
    for (const entry of entries) {
      const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) {
        await walk(path)
      } else if (entry.isFile()) {
        found.push(path)
      } else {
        throw new Error(`Refusing link or special file at ${dir}/${path}`)
      }
    }
  }
  await walk('')
  return found.sort()
}

/** Remove empty subdirectories left behind inside `dir` after pruning obsolete outputs. */
async function pruneEmptyDirs(dir: string, isRoot = false): Promise<void> {
  const stats = lstatSync(dir, { throwIfNoEntry: false })
  if (!stats || !stats.isDirectory()) return
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) await pruneEmptyDirs(resolve(dir, entry.name))
  }
  if (!isRoot && (await readdir(dir)).length === 0) await rmdir(dir)
}

function isGeneratedLibFile(file: string, content: string, pkgName: string): boolean {
  if (!file.endsWith('.js')) return false
  const firstLine = content.split(/\r?\n/, 1)[0] ?? ''
  return firstLine.startsWith(`/** ${pkgName} `)
    && firstLine.includes('Generated by scripts/build.mjs')
    && firstLine.endsWith('*/')
}

/**
 * Compile one module on its own, leaving every import specifier untouched.
 * Private modules keep their relative imports because the emitted tree mirrors
 * the source tree and the artifacts run from `lib/`.
 */
async function compileModule(
  build: Build,
  entry: string,
  options: BuildOptions,
  banner: string,
): Promise<string> {
  const result = await build({
    entryPoints: [entry],
    bundle: false,
    write: false,
    banner: { js: banner },
    legalComments: 'none',
    logLevel: 'warning',
    ...options,
  })
  const file = result.outputFiles?.[0]
  if (!file) throw new Error(`No JavaScript output for ${entry}`)
  return file.text
}

/** Bundle `entry` into `file`, checking for unexpected extra output files. */
async function bundle(
  build: Build,
  root: string,
  entry: string,
  file: string,
  options: BuildOptions,
): Promise<BuildArtifact[]> {
  const output = resolve(root, file)
  const { outputFiles = [] } = await build({
    absWorkingDir: root,
    entryPoints: [entry],
    outfile: output,
    bundle: true,
    write: false,
    jsx: 'automatic',
    legalComments: 'none',
    logLevel: 'warning',
    ...options,
  })
  const allowed = new Set([file, `${file}.map`])
  const artifacts = outputFiles.map(({ path, text }) => ({ file: toRelPosix(root, path), content: text }))
  const stray = artifacts.find((artifact) => !allowed.has(artifact.file))
  if (stray) throw new Error(`esbuild also wrote ${stray.file}; DSH loads only ${file}`)
  return artifacts
}

/**
 * Bundle a browser client and its on-demand chunks, each with a source map.
 *
 * A module that the main client and any chunk both need stays in the main client
 * so stateful singletons such as stores exist only once; each chunk reads those
 * exports through its injected loader (`__DSH_LOAD_PANEL__` by default).
 *
 * The files come in write order with the root client last: DSH derives the
 * revision in every URL from the root client, so a page never pairs a new client
 * with an old chunk.
 */
export async function buildClient(build: Build, source: ClientSource, options: BuildOptions): Promise<OutputFile[]> {
  const chunks: readonly LazyChunkTarget[] = source.chunks !== undefined
    ? source.chunks
    : [{
        entry: source.panel,
        file: source.chunkFile ?? DEFAULT_CHUNK_FILE,
        global: source.globalName ?? DEFAULT_CHUNK_GLOBAL,
      }]
  if (chunks.length === 0) {
    throw new Error('buildClient requires at least one lazy chunk')
  }

  // esbuild gives every file its real path, so a root reached through a link would match none of them.
  const root = realpathSync(options.absWorkingDir ?? process.cwd())
  const clientBaseName = basename(source.outfile)
  const seenFiles = new Set<string>([clientBaseName])
  const seenGlobals = new Set<string>()
  for (const chunk of chunks) {
    assertChunkFileName(chunk.file)
    if (chunk.file === clientBaseName) {
      throw new Error(`Lazy chunk file cannot equal client outfile: ${JSON.stringify(chunk.file)}`)
    }
    if (seenFiles.has(chunk.file)) {
      throw new Error(`Duplicate lazy chunk file name: ${JSON.stringify(chunk.file)}`)
    }
    seenFiles.add(chunk.file)
    assertIdentifier(chunk.global, 'lazyChunk.global')
    if (seenGlobals.has(chunk.global)) {
      throw new Error(`Duplicate lazy chunk global: ${JSON.stringify(chunk.global)}`)
    }
    seenGlobals.add(chunk.global)
    if (!existsSync(resolve(root, chunk.entry))) {
      throw new Error(`Missing lazy chunk entry: ${chunk.entry}`)
    }
  }

  const allowedExternals = options.external

  const script = async (
    entry: string,
    outfile: string,
    registration: string,
    { plugin, inject = [], allowChunkRefs = false }: { plugin: Plugin, inject?: string[], allowChunkRefs?: boolean },
  ): Promise<Bundle> => {
    const result = await build({
      jsx: 'automatic',
      minify: true,
      charset: 'utf8',
      logLevel: 'warning',
      ...options,
      absWorkingDir: root,
      entryPoints: [entry],
      outfile,
      bundle: true,
      format: 'cjs',
      platform: 'browser',
      plugins: [plugin, inlineCssPlugin, ...options.plugins ?? []],
      inject,
      banner: { js: `/** ${source.id} browser half. Generated by scripts/build.mjs from src/client/; do not edit by hand. */
window.__ModuleLoader__.load({ id: ${JSON.stringify(source.id)}, ${registration}
  const module = { exports: {} }; const exports = module.exports;` },
      footer: { js: 'return module.exports; } });' },
      sourcemap: 'linked',
      metafile: true,
      write: false,
    })
    if (allowedExternals !== undefined) {
      assertAllowedClientExternals(result.metafile, allowedExternals, allowChunkRefs)
    }
    // An imported stylesheet becomes a file of its own, which no page would load.
    const stray = result.outputFiles.find(({ path }) => path !== outfile && path !== `${outfile}.map`)
    if (stray) throw new Error(`esbuild also wrote ${stray.path}; DSH loads only ${outfile}`)
    return result
  }

  // What any chunk takes from the client can pull more modules into the client, and every chunk
  // then reads those from there as well. Repeat until the sets reach a fixed point.
  const files: string[] = []
  for (;;) {
    const names = files.length === 0
      ? new Map<string, readonly string[]>()
      : await exportsOf(build, files, { absWorkingDir: root, loader: options.loader ?? {} })
    const chunkBundles = []
    for (const chunk of chunks) {
      const bundle = await script(
        chunk.entry,
        resolve(dirname(source.outfile), chunk.file),
        `chunk: ${JSON.stringify(chunk.file)}, factory: hostRequire => client => {
  const require = id => client[id] ?? hostRequire(id);`,
        {
          plugin: clientModules(files, names, root),
          allowChunkRefs: true,
        },
      )
      chunkBundles.push({ file: chunk.file, global: chunk.global, bundle })
    }
    const client = await script(
      source.entry,
      source.outfile,
      'factory: require => {',
      { plugin: panelLoader(files, chunkBundles, root), inject: [LINK] },
    )
    const added = sourceFiles(client).filter((file) => !files.includes(file))
    if (added.length === 0) {
      return [...chunkBundles.flatMap(({ bundle }) => mapFirst(bundle)), ...mapFirst(client)]
    }
    files.push(...added.sort())
  }
}

/** The source files whose code a bundle contains; virtual modules are excluded. */
function sourceFiles({ metafile }: Bundle): string[] {
  return Object.values(metafile.outputs).flatMap(({ inputs }) => Object.entries(inputs))
    .filter(([file, { bytesInOutput }]) => bytesInOutput > 0 && !/^[\w-]+:/.test(file))
    .map(([file]) => file)
}

/**
 * The names that each file exports itself. An `export *` does not count, so the chunk must import
 * such a name from the file that defines it; the build stops with "No matching export" otherwise.
 */
async function exportsOf(
  build: Build,
  files: readonly string[],
  options: BuildOptions,
): Promise<ReadonlyMap<string, readonly string[]>> {
  const { metafile } = await build({
    ...options,
    entryPoints: files.map((file) => `./${file}`),
    format: 'esm',
    outdir: LINK,
    metafile: true,
    write: false,
  })
  return new Map(Object.values(metafile.outputs).flatMap(({ entryPoint, exports }) => (
    entryPoint === undefined ? [] : [[entryPoint, exports] as const]
  )))
}

/**
 * Stand in for the client's files where the chunk imports them, and read each export from the client.
 * Every name is a request of its own, so the finished chunk lists the names it really uses.
 */
function clientModules(files: readonly string[], names: ReadonlyMap<string, readonly string[]>, root: string): Plugin {
  return {
    name: LINK,
    setup(context) {
      const asUsual = {}
      context.onResolve({ filter: /.*/, namespace: 'file' }, async ({ path, pluginData, ...from }) => {
        if (pluginData === asUsual || from.kind === 'entry-point') return undefined
        const found = await context.resolve(path, { ...from, pluginData: asUsual })
        if (found.external || found.namespace !== 'file') return undefined
        const file = toRelPosix(root, found.path)
        if (!files.includes(file)) return undefined
        if (from.kind === 'require-call') {
          return { errors: [{ text: `The client also holds ${file}, so only an import can reach it` }] }
        }
        return { path: file, namespace: LINK }
      })
      context.onResolve({ filter: /.*/, namespace: LINK }, ({ path }) => ({ path, external: true, sideEffects: false }))
      context.onLoad({ filter: /.*/, namespace: LINK }, ({ path }) => ({
        contents: names.get(path)!.map((name) => `export { ${name} } from "${files.indexOf(path)}.${name}"`).join('\n'),
      }))
    },
  }
}

/** Define one loader global per chunk, sharing a deduplicated map of exports from the client. */
function panelLoader(
  files: readonly string[],
  chunkBundles: readonly { readonly file: string, readonly global: string, readonly bundle: Bundle }[],
  root: string,
): Plugin {
  const requestByPath = new Map<string, { readonly path: string, readonly name: string, readonly file: string }>()
  for (const { bundle } of chunkBundles) {
    for (const { imports } of Object.values(bundle.metafile.outputs)) {
      for (const { path } of imports) {
        if (requestByPath.has(path)) continue
        const [, index, name] = /^(\d+)\.(.+)$/.exec(path) ?? []
        if (name === undefined) continue
        requestByPath.set(path, { path, name, file: files[Number(index)] })
      }
    }
  }
  const requests = [...requestByPath.values()]
  const imports = requests.map(({ file, name }, index) => `import { ${name} as v${index} } from "./${file}"`).join('\n')
  const clientEntries = requests.map(({ path, name }, index) => (
    `  ${JSON.stringify(path)}: { ${name === 'default' ? '__esModule: true, ' : ''}get ${name}() { return v${index} } },`
  )).join('\n')
  const loaders = chunkBundles.map(({ file, global }, index) => `let __dshCached_${index}
const __dshPrefetch_${index} = async () => require.async(${JSON.stringify(`./${file}`)})
export const ${global} = Object.assign(async () => {
  const define = await __dshPrefetch_${index}()
  return __dshCached_${index} ??= define(__dshClient)
}, { prefetch: __dshPrefetch_${index} })`).join('\n')
  const contents = `${imports}
const __dshClient = {
${clientEntries}
}
${loaders}`
  return {
    name: LINK,
    setup(context) {
      context.onResolve({ filter: new RegExp(`^${LINK}$`) }, () => ({ path: 'loader', namespace: LINK }))
      context.onLoad({ filter: /.*/, namespace: LINK }, () => ({ contents, resolveDir: root }))
    },
  }
}

/** A script's source map is written before the script that names it. */
function mapFirst({ outputFiles }: Bundle): OutputFile[] {
  return [...outputFiles].sort((a, b) => Number(b.path.endsWith('.map')) - Number(a.path.endsWith('.map')))
}

/** Build every configured Host, Client, lazy chunk, `lib/`, and mirror artifact for the plugin at `inputRoot`. */
export async function buildPlugin(inputRoot: string, options: BuildPluginOptions = {}): Promise<BuildPluginResult> {
  const root = realpathSync(resolve(inputRoot))
  const check = options.check ?? false
  const { build, transform } = loadEsbuild(root)
  const pluginRequire = createRequire(resolve(root, 'package.json'))
  const pkg = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8')) as PackageManifest
  const buildConfig = pkg.dsh?.build ?? {}

  const clientExternal = [...new Set([...DEFAULT_CLIENT_EXTERNAL, ...(buildConfig.clientExternal ?? [])])]
  const hostExternal = [...new Set([...DEFAULT_HOST_EXTERNAL, ...(buildConfig.hostExternal ?? [])])]
  const clientTarget = buildConfig.clientTarget ?? (buildConfig.clientStylesGlobal !== undefined ? 'es2022' : 'es2020')
  const clientLoader = buildConfig.clientLoader
  const clientAlias = resolveClientAlias(buildConfig.clientAlias, pluginRequire)
  const clientOutfile = typeof pkg.exports?.['./client'] === 'string'
    ? pkg.exports['./client'].replace(/^\.\//, '')
    : 'client.js'

  if (buildConfig.clientStylesGlobal !== undefined) {
    assertIdentifier(buildConfig.clientStylesGlobal, 'dsh.build.clientStylesGlobal')
  }
  const extraLazyChunks = buildConfig.extraLazyChunks ?? []
  if (buildConfig.clientStylesGlobal !== undefined && (buildConfig.lazyChunk !== undefined || extraLazyChunks.length > 0)) {
    throw new Error('dsh.build.clientStylesGlobal cannot be combined with lazy chunks')
  }

  const targets: BuildArtifact[] = []

  const hostEntry = entryOf(root, ['src/host/index.ts', 'src/host/index.tsx'])
  if (hostEntry !== undefined) {
    const banner = `/** ${pkg.name} host half. Generated by scripts/build.mjs from src/host/; do not edit by hand. */`
    targets.push(...await bundle(build, root, hostEntry, 'index.js', {
      format: 'esm',
      platform: 'node',
      external: hostExternal,
      plugins: [hostModules],
      banner: { js: banner },
    }))
  }

  const clientEntry = entryOf(root, ['src/client/index.tsx', 'src/client/index.ts'])
  const configuredChunk = buildConfig.lazyChunk
  const panelEntry = configuredChunk !== undefined
    ? resolve(root, configuredChunk.entry)
    : entryOf(root, ['src/client/panel-chunk.tsx', 'src/client/panel-chunk.ts'])

  if (configuredChunk !== undefined && !existsSync(panelEntry!)) {
    throw new Error(`Missing lazy chunk entry: ${configuredChunk.entry}`)
  }
  for (const extra of extraLazyChunks) {
    if (!existsSync(resolve(root, extra.entry))) {
      throw new Error(`Missing lazy chunk entry: ${extra.entry}`)
    }
  }
  if (configuredChunk !== undefined && clientEntry === undefined) {
    throw new Error('dsh.build.lazyChunk requires a Client entry under src/client/index.ts(x)')
  }
  if (extraLazyChunks.length > 0 && clientEntry === undefined) {
    throw new Error('dsh.build.extraLazyChunks requires a Client entry under src/client/index.ts(x)')
  }

  const lazyChunks: LazyChunkTarget[] = [
    ...(panelEntry !== undefined
      ? [{
          entry: panelEntry,
          file: configuredChunk?.file ?? DEFAULT_CHUNK_FILE,
          global: configuredChunk?.global ?? DEFAULT_CHUNK_GLOBAL,
        }]
      : []),
    ...extraLazyChunks.map((extra) => ({
      entry: resolve(root, extra.entry),
      file: extra.file,
      global: extra.global,
    })),
  ]

  if (clientEntry !== undefined) {
    const absClientOutfile = resolve(root, clientOutfile)
    if (lazyChunks.length > 0) {
      if (buildConfig.clientStylesGlobal !== undefined) {
        throw new Error('dsh.build.clientStylesGlobal cannot be combined with lazy chunks')
      }
      const files = await buildClient(build, {
        id: pkg.name,
        entry: clientEntry,
        chunks: lazyChunks,
        outfile: absClientOutfile,
      }, {
        absWorkingDir: root,
        target: clientTarget,
        external: clientExternal,
        legalComments: 'none',
        ...(clientLoader !== undefined ? { loader: clientLoader } : {}),
        ...(clientAlias !== undefined ? { alias: clientAlias } : {}),
      })
      targets.push(...files.map(({ path, text }) => ({
        file: toRelPosix(root, path),
        content: text,
      })))
    } else if (buildConfig.clientStylesGlobal !== undefined) {
      const result = await build({
        absWorkingDir: root,
        entryPoints: [clientEntry],
        outfile: absClientOutfile,
        bundle: true,
        write: false,
        metafile: true,
        jsx: 'automatic',
        minify: false,
        legalComments: 'none',
        logLevel: 'warning',
        sourcemap: 'inline',
        format: 'cjs',
        platform: 'browser',
        target: clientTarget,
        external: clientExternal,
        ...(clientLoader !== undefined ? { loader: clientLoader } : {}),
        ...(clientAlias !== undefined ? { alias: clientAlias } : {}),
        plugins: [inlineCssPlugin],
      })
      assertAllowedClientExternals(result.metafile, clientExternal)
      const cssFile = clientOutfile.replace(/\.js$/, '.css')
      const allowed = new Set([clientOutfile, `${clientOutfile}.map`, cssFile, `${cssFile}.map`])
      const outputFiles = result.outputFiles ?? []
      const stray = outputFiles.find(({ path }) => !allowed.has(toRelPosix(root, path)))
      if (stray) throw new Error(`esbuild also wrote ${toRelPosix(root, stray.path)}; DSH loads only ${clientOutfile}`)
      const scriptFile = outputFiles.find(({ path }) => toRelPosix(root, path) === clientOutfile)
      if (!scriptFile) throw new Error(`No JavaScript output for ${clientEntry}`)
      const stylesFile = outputFiles.find(({ path }) => toRelPosix(root, path) === cssFile)
      if (!stylesFile) {
        throw new Error(`Missing CSS output for ${clientEntry} (expected ${cssFile} for dsh.build.clientStylesGlobal)`)
      }
      // Minify after bundling so CSS module class names are preserved instead of shortened globally.
      const transformOptions = { target: clientTarget, minify: true, charset: 'utf8', legalComments: 'none' } as const
      const stylesheet = await transform(stylesFile.text, { ...transformOptions, loader: 'css' })
      const client = await transform(scriptFile.text, {
        ...transformOptions,
        format: 'cjs',
        sourcemap: 'external',
        ...clientEnvelope(pkg.name, { global: buildConfig.clientStylesGlobal, css: stylesheet.code }),
      })
      targets.push(
        { file: `${clientOutfile}.map`, content: client.map },
        { file: clientOutfile, content: `${client.code}//# sourceMappingURL=${basename(clientOutfile)}.map\n` },
      )
    } else {
      const envelope = clientEnvelope(pkg.name)
      const result = await build({
        absWorkingDir: root,
        entryPoints: [clientEntry],
        outfile: absClientOutfile,
        bundle: true,
        write: false,
        metafile: true,
        jsx: 'automatic',
        legalComments: 'none',
        logLevel: 'warning',
        format: 'cjs',
        platform: 'browser',
        target: clientTarget,
        external: clientExternal,
        ...(clientLoader !== undefined ? { loader: clientLoader } : {}),
        ...(clientAlias !== undefined ? { alias: clientAlias } : {}),
        plugins: [inlineCssPlugin],
        banner: { js: envelope.banner },
        footer: { js: envelope.footer },
        minify: true,
        charset: 'utf8',
        sourcemap: 'linked',
      })
      assertAllowedClientExternals(result.metafile, clientExternal)
      const allowed = new Set([clientOutfile, `${clientOutfile}.map`])
      const outputFiles = result.outputFiles ?? []
      const stray = outputFiles.find(({ path }) => !allowed.has(toRelPosix(root, path)))
      if (stray) throw new Error(`esbuild also wrote ${toRelPosix(root, stray.path)}; DSH loads only ${clientOutfile}`)
      const sorted = [...outputFiles].sort((a, b) => Number(b.path.endsWith('.map')) - Number(a.path.endsWith('.map')))
      targets.push(...sorted.map(({ path, text }) => ({ file: toRelPosix(root, path), content: text })))
    }
  }

  for (const extra of buildConfig.extraHostBundles ?? []) {
    const entryPath = extra.entry.startsWith('.') || extra.entry.startsWith('src/')
      ? resolve(root, extra.entry)
      : pluginRequire.resolve(extra.entry)
    const banner = `/** ${pkg.name} host bundle (${extra.file}). Generated by scripts/build.mjs; do not edit by hand. */`
    targets.push(...await bundle(build, root, entryPath, extra.file, {
      format: 'esm',
      platform: 'node',
      target: 'es2022',
      external: hostExternal,
      banner: { js: banner },
    }))
  }

  // Private Host modules stay separate artifacts: tests and published packages
  // import `lib/<path>.js` directly, so the Host bundle must not inline them away.
  const moduleDir = resolve(root, 'src/lib')
  const bundledLib = new Set(buildConfig.bundledLib ?? [])
  const relativeLibModules: Plugin = {
    name: 'relative-lib-modules',
    setup(context) {
      context.onResolve({ filter: /^\.\.?\// }, (args) => {
        if (args.resolveDir === moduleDir) return { path: args.path, external: true }
        return undefined
      })
    },
  }
  const moduleBanner = `/** ${pkg.name} host runtime module. Generated by scripts/build.mjs from src/lib/; do not edit by hand. */`
  for (const path of await filesIn(root, 'src/lib')) {
    if (!path.endsWith('.ts') || path.endsWith('.d.ts')) continue
    const entry = resolve(moduleDir, path)
    const file = `lib/${path.replace(/\.ts$/, '.js')}`
    const libOptions: BuildOptions = { format: 'esm', platform: 'node', target: 'es2022' }
    if (bundledLib.has(path)) {
      targets.push(...await bundle(build, root, entry, file, {
        ...libOptions,
        external: hostExternal,
        ...(buildConfig.externalRelativeLib ? { plugins: [relativeLibModules] } : {}),
        banner: { js: moduleBanner },
      }))
    } else {
      targets.push({ file, content: await compileModule(build, entry, libOptions, moduleBanner) })
    }
  }

  if (buildConfig.clientMirror !== undefined) {
    const clientModuleDir = resolve(root, 'src/client')
    const bundledMirror = new Set(buildConfig.clientMirror.bundled ?? [])
    const mirrorBanner = `/** ${pkg.name} Client module for Node tests. Generated by scripts/build.mjs from src/client/; do not edit by hand. */`
    for (const path of await filesIn(root, 'src/client')) {
      if (!path.endsWith('.ts') || path.endsWith('.d.ts')) continue
      const entry = resolve(clientModuleDir, path)
      const file = `lib/client/${path.replace(/\.ts$/, '.js')}`
      const mirrorOptions: BuildOptions = { format: 'esm', platform: 'neutral', target: 'es2020' }
      if (bundledMirror.has(path)) {
        targets.push(...await bundle(build, root, entry, file, {
          ...mirrorOptions,
          banner: { js: mirrorBanner },
        }))
      } else {
        targets.push({ file, content: await compileModule(build, entry, mirrorOptions, mirrorBanner) })
      }
    }
  }

  if (targets.length === 0) {
    throw new Error('no Host or Client entry under src/; nothing to build')
  }

  const expected = new Set<string>()
  for (const { file } of targets) {
    if (expected.has(file)) throw new Error(`Duplicate build target: ${file}`)
    expected.add(file)
  }

  // Inspect the entire output tree before modifying anything. Only this package's
  // generated modules can be removed after a source is renamed or deleted.
  const obsolete: string[] = []
  for (const path of await filesIn(root, 'lib')) {
    const file = `lib/${path}`
    const content = file.endsWith('.js') ? await readFile(resolve(root, file), 'utf8') : ''
    if (!isGeneratedLibFile(file, content, pkg.name)) {
      throw new Error(`Refusing unknown file ${file}`)
    }
    if (!expected.has(file)) obsolete.push(file)
  }
  for (const { file } of targets) {
    const stats = lstatSync(resolve(root, file), { throwIfNoEntry: false })
    if (stats && (!stats.isFile() || stats.nlink > 1)) {
      throw new Error(`Refusing unsafe output ${file}`)
    }
  }

  let stale = false
  for (const file of obsolete) {
    if (check) {
      console.error(`${file} has no source; run \`node scripts/build.mjs\`.`)
      stale = true
    } else {
      await unlink(resolve(root, file))
      console.log(`removed ${file}`)
    }
  }
  for (const { file, content } of targets) {
    const output = resolve(root, file)
    if (check) {
      const current = existsSync(output) ? await readFile(output, 'utf8') : ''
      if (current !== content) {
        console.error(`${file} is stale; run \`node scripts/build.mjs\`.`)
        stale = true
      } else {
        console.log(`${file} is up to date.`)
      }
    } else {
      await mkdir(dirname(output), { recursive: true })
      await writeFile(output, content)
      console.log(`wrote ${file} (${(Buffer.byteLength(content) / 1024).toFixed(1)} KiB)`)
    }
  }
  if (!check) {
    await pruneEmptyDirs(resolve(root, 'lib'), true)
  }

  return { stale, targets, obsolete }
}

async function runCli(): Promise<void> {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const check = process.argv.includes('--check')
  const { stale } = await buildPlugin(root, { check })
  if (stale) process.exitCode = 1
}

const invoked = process.argv[1]
if (invoked !== undefined && existsSync(invoked) && realpathSync(invoked) === realpathSync(fileURLToPath(import.meta.url))) {
  await runCli()
}
