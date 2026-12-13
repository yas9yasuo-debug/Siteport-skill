import { execFileSync } from 'node:child_process'
import { lstat, open, realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'

// Reject UNC paths, device aliases, alternate streams and ambiguous Windows names.
export function validName(part) {
  return !/[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(part) &&
    !/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(part)
}

export async function checkLocalPaths(folder, output, temp) {
  const paths = [folder, output, temp]
  for (const name of paths) {
    if (!/^[a-z]:\\/i.test(name) || !name.slice(3).split('\\').every(validName))
      throw new Error('Local paths required')
  }
  // A drive letter can be a mapped network share. Check before touching its files.
  const drives = [...new Set(paths.map(name => name.slice(0, 2)))].join(',')
  execFileSync(join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'), [
    '-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop'; foreach ($d in $env:SITEPORT_DRIVES.Split(',')) { if ([IO.DriveInfo]::new($d).DriveType.ToString() -notin 'Fixed','Removable','Ram') { exit 1 } }",
  ], { windowsHide: true, stdio: 'ignore', env: { ...process.env, SITEPORT_DRIVES: drives } })
  for (const directory of [folder, dirname(output), temp])
    await walk(directory.slice(0, 3), directory.slice(3).split('\\').filter(Boolean))
}

async function walk(root, parts) {
  let current = root, info
  for (const part of parts) {
    current = join(current, part)
    info = await lstat(current, { bigint: true })
    if (info.isSymbolicLink()) throw new Error('Link or junction')
  }
  return info
}

export async function openWindowsAsset(root, parts) {
  if (!parts.every(validName)) throw new Error('Invalid filename')
  const expected = await walk(root, parts)
  if (!expected.isFile() || expected.nlink !== 1n) throw new Error('Invalid file')
  const name = join(root, ...parts)
  const file = await open(name, 'r')
  try {
    const actual = await file.stat({ bigint: true })
    if (actual.ino !== expected.ino || actual.dev !== expected.dev ||
        (await realpath(name)).toLowerCase() !== name.toLowerCase())
      throw new Error('Path changed')
    return file
  } catch (error) {
    await file.close()
    throw error
  }
}
