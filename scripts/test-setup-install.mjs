import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
await build({
  entryPoints: ['tests/setup-install.test.ts'], outfile: 'work/setup-install-tests.cjs',
  bundle: true, platform: 'node', format: 'cjs'
})
execFileSync(process.execPath, ['--test', 'work/setup-install-tests.cjs'], { stdio: 'inherit' })
