import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Chromium's debugging pipe carries NUL-delimited JSON. No debugging TCP port.
async function* messages(pipe) {
  let rest = ''
  for await (const chunk of pipe.setEncoding('utf8')) {
    const frames = (rest + chunk).split('\0')
    rest = frames.pop()
    for (const frame of frames) yield JSON.parse(frame)
  }
  throw new Error('Chromium disconnected')
}

async function visit(browser, origin, key) {
  const input = messages(browser.stdio[4])
  let id = 0, sessionId
  function send(method, params = {}) {
    browser.stdio[3].write(JSON.stringify({ id: ++id, method, params, sessionId }) + '\0')
  }
  async function setup(method, params) {
    send(method, params)
    while (true) {
      const { value: message } = await input.next()
      if (message.error) throw new Error('Chromium setup failed')
      if (message.id === id) return message.result
    }
  }
  const { browserContextId } = await setup('Target.createBrowserContext')
  await setup('Browser.setDownloadBehavior', { behavior: 'deny', browserContextId })
  const { targetId } = await setup('Target.createTarget', { url: 'about:blank', browserContextId })
  sessionId = (await setup('Target.attachToTarget', { targetId, flatten: true })).sessionId
  await setup('Page.enable')
  // Peer connections can send traffic outside the HTTP interception path.
  await setup('Page.addScriptToEvaluateOnNewDocument', {
    source: 'delete globalThis.RTCPeerConnection; delete globalThis.webkitRTCPeerConnection',
  })
  await setup('Network.enable')
  await setup('Network.setBypassServiceWorker', { bypass: true })
  await setup('Fetch.enable')

  const page = origin + '/index.html'
  const pending = new Map()
  const issues = []
  send('Page.navigate', { url: page })
  const navigation = id
  let loaded = false
  for await (const { id: reply, result, method, params: p, error } of input) {
    if (error) throw new Error('Chromium command failed')
    if (reply === navigation && result.errorText) throw new Error('Navigation failed')
    if (method === 'Fetch.requestPaused') {
      const { request, requestId } = p
      const url = new URL(request.url)
      if (url.protocol === 'http:' && url.origin === origin && !url.username && !url.password &&
          request.method === 'GET' && !Object.keys(request.headers).some(h => h.toLowerCase() === 'service-worker')) {
        send('Fetch.continueRequest', { requestId, headers: [{ name: 'X-SitePort', value: key }] })
      } else {
        send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
      }
    }
    if (method === 'Network.requestWillBeSent') {
      const source = p.initiator.stack?.callFrames[0] ?? p.initiator
      const line = source.url === page && source.lineNumber >= 0 ? source.lineNumber + 1 : undefined
      pending.set(p.requestId, { line, resource: p.type })
    }
    if (method === 'Network.responseReceived' || method === 'Network.loadingFailed') {
      if (p.type === 'Document' && p.response?.url === page) {
        if (p.response.status !== 200) throw new Error('Navigation failed')
        loaded = true
      }
      const item = pending.get(p.requestId)
      pending.delete(p.requestId)
      if (!item || (p.response && p.response.status < 400)) continue
      const blocked = p.blockedReason || p.errorText === 'net::ERR_BLOCKED_BY_CLIENT'
      const reason = blocked ? 'Blocked by policy' : 'Request failed'
      issues.push({ ...item, error: p.response ? `HTTP ${p.response.status}` : reason })
    }
    if (method === 'Page.loadEventFired' && loaded) return issues
  }
}

function browserPath() {
  if (process.platform !== 'win32') return 'chromium'
  const locations = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA]
  for (const base of locations.filter(Boolean)) {
    for (const browser of ['Microsoft/Edge/Application/msedge.exe', 'Google/Chrome/Application/chrome.exe']) {
      const path = join(base, browser)
      if (existsSync(path)) return path
    }
  }
  throw new Error('Install Microsoft Edge or Chrome')
}

export async function inspect(origin, key) {
  const executable = browserPath()
  const profile = await mkdtemp(join(tmpdir(), 'siteport-'))
  const browser = spawn(executable, [
    '--headless', '--no-startup-window', '--no-first-run', '--remote-debugging-pipe',
    '--user-data-dir=' + profile, '--disable-background-networking', '--disable-sync',
    '--disable-component-update', '--disable-extensions', '--disable-breakpad',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    // Default-deny even speculative connections that bypass request interception.
    '--proxy-server=http://blocked.invalid', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--proxy-bypass-list=<-loopback>;' + origin,
  ], {
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
    env: { ...process.env, HOME: profile, XDG_CONFIG_HOME: profile, XDG_CACHE_HOME: profile,
      TEMP: profile, TMP: profile, TMPDIR: profile },
  })
  const closed = new Promise(done => browser.once('close', done))
  const stop = () => browser.kill('SIGKILL')
  browser.on('error', stop)
  browser.stdio[3].on('error', stop)
  const deadline = setTimeout(stop, 30000)
  try {
    return await visit(browser, origin, key)
  } finally {
    browser.stdio[3].end()
    await closed
    clearTimeout(deadline)
    await rm(profile, { recursive: true, force: true, maxRetries: 3 })
  }
}
