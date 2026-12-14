import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { test } from 'node:test'

const reporter = new URL('../scripts/guard.mjs', import.meta.url).href

async function project(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'guard test '))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  await writeFile(join(cwd, 'suite.mjs'), `
    import test from 'node:test'
    import assert from 'node:assert/strict'
    import { total } from './code.mjs'
    test('secret-942', () => {
      console.log('secret-942')
      assert.equal(total(2, 3), 5, 'secret-942')
    })
  `)
  return cwd
}

function check(cwd, file = 'suite.mjs', env = {}) {
  const childEnv = { ...process.env, ...env }
  delete childEnv.NODE_TEST_CONTEXT
  const result = spawnSync(process.execPath, ['--test', '--test-reporter=' + reporter, file],
    { cwd, encoding: "utf8", env: childEnv })
  if (result.error) throw result.error
  assert.doesNotMatch(result.stdout + result.stderr, /secret-942|guard test /)
  return { exit: result.status, ...JSON.parse(result.stdout) }
}

test('a regression alerts the agent until the implementation passes again', async t => {
  const cwd = await project(t)
  const code = join(cwd, 'code.mjs')
  const correct = 'export const total = (a,b) => a + b'
  await writeFile(code, correct)
  const before = check(cwd)
  assert.equal(before.action, 'checked')
  assert.equal(before.passed, 1)
  await writeFile(code, 'export const total = (a,b) => a - b')
  const broken = check(cwd)
  assert.equal(broken.exit, 1)
  assert.equal(broken.action, 'review-and-repair')
  assert.equal(broken.failures.length, 1)
  assert.equal(broken.failures[0].line, 5)
  assert.deepEqual(check(cwd).failures, broken.failures)
  await writeFile(code, correct)
  assert.deepEqual(check(cwd), before)
})

test('skipped or empty runs cannot confirm a repair', async t => {
  const cwd = await project(t)
  for (const body of ['', "import test from 'node:test'; test.skip('secret-942', () => {})"]) {
    await writeFile(join(cwd, 'empty.mjs'), body)
    assert.equal(check(cwd, 'empty.mjs').action, 'verify-coverage')
  }
})

test('a local certificate policy warning is visible even with passing tests', async t => {
  const cwd = await project(t)
  await writeFile(join(cwd, 'code.mjs'), 'export const total = (a,b) => a+b')
  const result = check(cwd, 'suite.mjs', { NODE_TLS_REJECT_UNAUTHORIZED: '0' })
  assert.equal(result.action, 'review-and-repair')
  assert.deepEqual(result.settings, ['restore-certificate-verification'])
})
