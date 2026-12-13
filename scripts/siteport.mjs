import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { constants as fs } from 'node:fs'
import { open, realpath, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { inspect } from './browser.mjs'
import { checkLocalPaths, openWindowsAsset } from './windows.mjs'

const types = {
  '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript',
  '.mjs': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.woff2': 'font/woff2',
}

// Pin each directory while opening the next component. Never follow a project symlink.
async function openLinuxAsset(root, parts) {
  let file = await open(root, fs.O_DIRECTORY | fs.O_NOFOLLOW)
  try {
    for (const [i, part] of parts.entries()) {
      const flags = i === parts.length - 1 ? fs.O_NONBLOCK : fs.O_DIRECTORY
      const next = await open(`/proc/self/fd/${file.fd}/${part}`, flags | fs.O_NOFOLLOW)
      await file.close()
      file = next
    }
    return file
  } catch (error) {
    await file.close()
    throw error
  }
}

async function readAsset(root, path) {
  const parts = path.slice(1).split('/')
  if (parts.some(part => !part || part === '.' || part === '..' || /[\\\0]/.test(part)))
    throw new Error('Invalid path')
  const file = await (process.platform === 'win32' ? openWindowsAsset : openLinuxAsset)(root, parts)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.nlink !== 1) throw new Error('Invalid file')
    return await file.readFile()
  } finally {
    await file.close()
  }
}

export function siteServer(root, key) {
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-DNS-Prefetch-Control', 'off')
    res.setHeader('Content-Security-Policy', [
      "default-src 'self' data: blob: 'unsafe-inline'", "worker-src 'none'",
      "object-src 'none'", "frame-src 'none'", "form-action 'none'",
      "base-uri 'self'", 'sandbox allow-same-origin allow-scripts',
    ].join('; '))
    if (req.method !== 'GET' || req.headers.host !== `127.0.0.1:${server.address().port}` ||
        req.headers['x-siteport'] !== key || req.headers['service-worker'] || !req.url.startsWith('/')) {
      return res.writeHead(403).end()
    }
    try {
      const path = decodeURIComponent(req.url.split('?', 1)[0])
      const body = await readAsset(root, path)
      res.setHeader('Content-Type', types[extname(path).toLowerCase()] ?? 'application/octet-stream')
      res.end(body)
    } catch (error) {
      res.writeHead(error.code === 'ENOENT' ? 404 : 403).end()
    }
  })
  return server
}

export async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return `http://127.0.0.1:${server.address().port}`
}

export async function scan(folder, report) {
  if (process.platform === 'win32') await checkLocalPaths(resolve(folder), resolve(report), resolve(tmpdir()))
  else if (process.platform !== 'linux') throw new Error('Unsupported operating system')
  const root = await realpath(folder)
  if (!(await stat(root)).isDirectory()) throw new Error('Invalid site directory')
  const output = join(await realpath(dirname(resolve(report))), basename(report))
  for (const path of [output, await realpath(tmpdir())]) {
    const rel = relative(root, path)
    if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) throw new Error('Output or temp directory inside site')
  }
  const key = randomUUID()
  const server = siteServer(root, key)
  const origin = await listen(server)
  try {
    const issues = await inspect(origin, key)
    const result = JSON.stringify({ page: 'index.html', issues }, null, 2)
    await writeFile(output, result + '\n', { flag: 'wx', mode: 0o600 })
    return issues.length
  } finally {
    server.close()
    server.closeAllConnections()
  }
}

if (import.meta.main) {
  if (process.argv.length !== 4) {
    console.error('Usage: node siteport.mjs <site-directory> <new-report.json>')
    process.exitCode = 1
  } else {
    try {
      console.log(await scan(...process.argv.slice(2)))
    } catch (error) {
      console.error('Scan failed. Check index.html, the new report path and the sandboxed browser.')
      process.exitCode = error.code === 'EEXIST' ? 2 : 1
    }
  }
}
