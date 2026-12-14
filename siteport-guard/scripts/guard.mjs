import { hash } from 'node:crypto'
import { relative, resolve } from 'node:path'
import { DEFAULT_MIN_VERSION } from 'node:tls'

// Consume Node test events locally. Never forward test names, output or error messages.
export default async function* guard(events) {
  const settings = []
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0')
    settings.push('restore-certificate-verification')
  if (['TLSv1', 'TLSv1.1'].includes(DEFAULT_MIN_VERSION))
    settings.push('require-tls-1.2-or-higher')

  const failures = []
  let passed = 0
  let skipped = 0
  for await (const { type, data } of events) {
    if (type !== 'test:pass' && type !== 'test:fail') continue
    if (data.skip || data.todo) {
      skipped++
    } else if (type === 'test:fail') {
      const file = data.file ? relative(process.cwd(), data.file) : ''
      const id = hash('sha256', file + '\0' + data.name).slice(0, 16)
      const issue = { id }
      if (Number.isSafeInteger(data.line)) issue.line = data.line
      failures.push(issue)
    } else if (data.file && data.line === 1 && data.column === 1 && resolve(data.name) === data.file) {
      skipped++
    } else {
      passed++
    }
  }
  const action = failures.length || settings.length ? 'review-and-repair'
    : skipped || !passed ? 'verify-coverage' : 'checked'
  yield JSON.stringify({ action, settings, failures, passed, skipped }) + '\n'
}
