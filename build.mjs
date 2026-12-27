// Build step: bundle src/index.ts into the published index.js entry.
// Runtime deps (@deepseek-ai/*) and node:* builtins stay external, matching
// how the DeepSeek Harness installation resolves them at runtime.
//
// Usage: node build.mjs
import { build } from 'esbuild'
import { copyFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))

await build({
  entryPoints: [resolve(here, 'src/index.ts')],
  outfile: resolve(here, 'index.js'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'es2024',
  external: ['@deepseek-ai/*', 'node:*'],
  sourcemap: false,
})

// The browser half ships as the loader-factory format verbatim; keep the
// committed root artifact in sync with its source in src/.
copyFileSync(resolve(here, 'src/client.js'), resolve(here, 'client.js'))

console.log('built index.js and client.js')
