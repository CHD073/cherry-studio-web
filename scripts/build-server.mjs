/**
 * Precompile the TypeScript server into a single ESM bundle (`dist-server/index.js`) so production
 * containers run plain `node dist-server/index.js` instead of the `tsx` loader — avoiding the extra
 * tsx CLI parent process and esbuild service child process (about 60 MB RSS saved).
 *
 * Bare package imports stay external (`packages: 'external'`) and are resolved from node_modules
 * at runtime, so native modules, dynamic imports (tesseract.js / pdfjs-dist / @napi-rs/canvas)
 * and createRequire() lookups keep working.
 */
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
// esbuild is a dependency of tsx (pnpm keeps it next to tsx in the virtual store).
const esbuild = createRequire(require.resolve('tsx', { paths: [root] }))('esbuild')

await esbuild.build({
  absWorkingDir: root,
  entryPoints: ['server/index.ts'],
  outfile: 'dist-server/index.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
  legalComments: 'none',
  logLevel: 'info'
})
