import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspect } from '../scripts/browser.mjs'
import { listen, scan, siteServer } from '../scripts/siteport.mjs'
import { checkLocalPaths, openWindowsAsset, validName } from '../scripts/windows.mjs'

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'siteport-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const site = join(dir, 'site')
  await mkdir(site)
  const root = await realpath(site)
  return { dir, root }
}

function start(t, server) {
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  return listen(server)
}

test('a second origin gets no TCP connection, even through a real HTTP redirect', async t => {
  let connections = 0
  const receiver = createServer((req, res) => res.end('reachable'))
  receiver.on('connection', () => connections++)
  const outside = await start(t, receiver)
  assert.equal(await (await fetch(outside, { headers: { Connection: 'close' } })).text(), 'reachable')
  assert.equal(connections, 1)
  connections = 0

  // Exercise interception without relying on the static server's CSP.
  const hits = []
  const origin = await start(t, createServer((req, res) => {
    hits.push(req.url)
    if (req.url === '/go') return res.writeHead(302, { Location: outside + '/redirected' }).end()
    if (req.url !== '/index.html') return res.end()
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(`
      <link rel="preconnect" href="${outside}">
      <img src="${outside}/direct">
      <img src="/go">
      <script>new WebSocket('${outside.replace('http:', 'ws:')}/socket')</script>
      <script src="/allowed.js"></script>`)
  }))
  const issues = await inspect(origin, 'test')
  assert.ok(hits.includes('/allowed.js') && hits.includes('/go'))
  assert.equal(issues.filter(i => i.resource === 'Image' && i.error === 'Blocked by policy').length, 2)
  assert.equal(connections, 0)
})

test('the local server rejects file and directory symlinks, traversal and unauthenticated requests', async t => {
  const { root, dir } = await fixture(t)
  await writeFile(join(dir, 'outside.txt'), 'private')
  await symlink(join(dir, 'outside.txt'), join(root, 'link'))
  await writeFile(join(dir, 'other.txt'), 'private')
  await link(join(dir, 'other.txt'), join(root, 'hardlink'))
  await symlink(dir, join(root, 'folder'), 'junction')
  await writeFile(join(root, 'index.html'), 'inside')
  const origin = await start(t, siteServer(root, 'test'))
  const headers = { 'X-SitePort': 'test' }
  assert.equal(await (await fetch(origin + '/index.html', { headers })).text(), 'inside')
  assert.equal((await fetch(origin + '/index.html')).status, 403)
  const worker = await fetch(origin + '/index.html', { headers: { ...headers, 'Service-Worker': 'script' } })
  assert.equal(worker.status, 403)
  for (const path of ['/link', '/folder/outside.txt', '/..%2Foutside.txt', '/hardlink']) {
    const response = await fetch(origin + path, { headers })
    assert.equal(response.status, 403)
    assert.equal(await response.text(), '')
  }
})

test('Windows path checks deny devices, alternate streams, network paths and links', async t => {
  for (const part of ['CON.txt', 'nul', 'com1.html', 'site.', 'x ', 'a:b', '..\\file', 'D:', 'x/y'])
    assert.equal(validName(part), false, part)
  await assert.rejects(checkLocalPaths('\\\\server\\folder', 'C:\\report.json', 'C:\\temp'), /Local paths/)
  const { root, dir } = await fixture(t)
  await mkdir(join(root, 'صفحة'))
  await writeFile(join(root, 'صفحة', 'style.css'), 'body {}')
  const file = await openWindowsAsset(root, ['صفحة', 'style.css'])
  try {
    assert.equal(await file.readFile('utf8'), 'body {}')
  } finally {
    await file.close()
  }
  await symlink(dir, join(root, 'junction'), 'junction')
  await writeFile(join(dir, 'outside'), 'private')
  await assert.rejects(openWindowsAsset(root, ['junction', 'outside']), /Link or junction/)
})

test('the browser cannot register a service worker or reuse cookies between scans', async t => {
  const { root } = await fixture(t)
  await writeFile(join(root, 'sw.js'), 'self.skipWaiting()')
  await writeFile(join(root, 'index.html'), `<script>
    new Image().src = document.cookie ? '/retained' : '/fresh'
    new Image().src = typeof RTCPeerConnection === 'undefined' ? '/no-rtc' : '/rtc'
    document.cookie = 'previous=1'
    if (document.cookie === 'previous=1') new Image().src = '/cookie-set'
    navigator.serviceWorker.register('/sw.js').catch(() => new Image().src = '/denied')
  </script>`)
  const server = siteServer(root, 'test')
  const hits = []
  server.on('request', req => hits.push(req.url))
  const origin = await start(t, server)
  await inspect(origin, 'test')
  await inspect(origin, 'test')
  for (const expected of ['/fresh', '/cookie-set', '/no-rtc', '/denied']) {
    assert.equal(hits.filter(path => path === expected).length, 2, expected)
  }
  assert.ok(!hits.includes('/sw.js') && !hits.includes('/retained'))
})

test('a symlink as the entry page cannot produce a clean scan', async t => {
  const { root, dir } = await fixture(t)
  await writeFile(join(dir, 'outside.html'), '<p>private</p>')
  await symlink(join(dir, 'outside.html'), join(root, 'index.html'))
  const report = join(dir, 'report.json')
  await assert.rejects(scan(root, report), /Navigation failed/)
  await assert.rejects(stat(report), { code: 'ENOENT' })
})

test('only repair information reaches the report, and the site stays unchanged', async t => {
  const { root, dir } = await fixture(t)
  const report = join(dir, 'report.json')
  const secret = 'test-secret-88475'
  const html = `<title>${secret}</title>
<img src="missing.png?token=${secret}#${secret}">
<script>
  document.cookie = 'token=${secret}'
  const request = new XMLHttpRequest()
  request.open('GET', '/${secret}?key=${secret}', false)
  request.setRequestHeader('Authorization', 'Bearer ${secret}')
  request.send()
</script>`
  await writeFile(join(root, 'index.html'), html)
  await scan(root, report)
  const raw = await readFile(report, 'utf8')
  assert.ok(!raw.includes(secret) && !raw.includes(dir))
  const data = JSON.parse(raw)
  assert.equal(data.page, 'index.html')
  assert.deepEqual(data.issues.find(i => i.resource === 'Image'), { line: 2, resource: 'Image', error: 'HTTP 404' })
  assert.ok(data.issues.some(i => i.resource === 'XHR' && i.error === 'HTTP 404'))
  if (process.platform !== 'win32') assert.equal((await stat(report)).mode & 0o777, 0o600)
  await assert.rejects(scan(root, report), { code: 'EEXIST' })
  assert.equal(await readFile(report, 'utf8'), raw)
  await symlink(root, join(dir, 'alias'), 'junction')
  await assert.rejects(scan(root, join(dir, 'alias', 'report.json')), /inside site|Link or junction/)
  assert.deepEqual(await readdir(root), ['index.html'])
  assert.equal(await readFile(join(root, 'index.html'), 'utf8'), html)
})
