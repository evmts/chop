import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

test('the solid budget requires its built entry even with a valid lazy chunk', (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'chop-budget-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const output = join(dir, 'ui/dist')
	mkdirSync(join(dir, 'bench'))
	mkdirSync(join(output, 'assets'), { recursive: true })
	copyFileSync(new URL('./frontend.mjs', import.meta.url), join(dir, 'bench/frontend.mjs'))
	const html = readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8')
	assert.ok(html.includes('/solid/index.tsx'))
	writeFileSync(join(output, 'index.html'), html.replace('/solid/index.tsx', '/assets/solid.js?v=1'))
	writeFileSync(join(output, 'assets/lazy.js'), 'export const lazy = true')
	const run = () =>
		spawnSync(process.execPath, ['--experimental-vm-modules', 'bench/frontend.mjs'], {
			cwd: dir,
			encoding: 'utf8',
		})
	const missing = run()
	assert.equal(missing.status, 1)
	assert.match(missing.stderr, /Missing or empty module/)
	assert.equal(missing.stdout, '')
	writeFileSync(join(output, 'assets/solid.js'), 'import "./lazy.js"')
	const built = run()
	assert.equal(built.status, 0, built.stderr)
	assert.equal(JSON.parse(built.stdout).scripts, 2)
	assert.equal(JSON.parse(built.stdout).samples.length, 5)
})
