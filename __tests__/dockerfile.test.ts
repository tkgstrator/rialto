import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parse } from 'yaml'

test('the server does not run as root, and owns its data directory', async () => {
  const dockerfile = await Bun.file(path.resolve(import.meta.dir, '../Dockerfile')).text()
  // Instructions of the last stage, which is the image.
  const runtime = dockerfile.slice(dockerfile.lastIndexOf('\nFROM '))
  const users = [...runtime.matchAll(/^USER\s+(\S+)/gm)]
  expect(users.map(([, name]) => name)).toEqual(['rialto'])
  expect(runtime).toMatch(/useradd --uid 10001 /)
  const [user] = users
  const chown = runtime.indexOf('install -d -o rialto -g rialto -m 0700 /data')
  const volume = runtime.indexOf('\nVOLUME /data')
  expect(chown).toBeGreaterThan(-1)
  // A volume keeps the owner the directory had when it was declared.
  expect(volume).toBeGreaterThan(chown)
  // Prisma's engine has to be there already: this user could not add it.
  expect(runtime.slice(0, user.index)).toContain('RUN bunx prisma version')
  expect(runtime.slice(user.index)).toMatch(/\nENTRYPOINT /)
})

test('the image has the licence, which the build context must not leave out', async () => {
  const root = path.resolve(import.meta.dir, '..')
  const dockerfile = await Bun.file(path.join(root, 'Dockerfile')).text()
  const runtime = dockerfile.slice(dockerfile.lastIndexOf('\nFROM '))
  expect(runtime).toMatch(/^COPY (?:\S+ )*LICENSE (?:\S+ )*\.\/$/m)
  const ignored = (await Bun.file(path.join(root, '.dockerignore')).text()).split('\n')
  expect(ignored).not.toContain('LICENSE')
})

// Runs the script out of the Dockerfile, with a stand-in for the network.
test('another agy than the one expected fails the build', async () => {
  const dockerfile = await Bun.file(path.resolve(import.meta.dir, '../Dockerfile')).text()
  const script = /<<'EOF' \/tmp\/fetch\.ts\n([\s\S]*?)\nEOF\n/.exec(dockerfile)
  if (script === null) throw new Error('the Dockerfile has no fetch script')
  const dir = mkdtempSync(path.join(tmpdir(), 'rialto-harnesses-'))
  try {
    const network = `globalThis.fetch = async (url) =>
  String(url).includes('antigravity') ? Response.json({ version: '9.9.9', url: 'x', sha512: 'x' }) : new Promise(() => {})
`
    writeFileSync(path.join(dir, 'network.ts'), network)
    writeFileSync(path.join(dir, 'fetch.ts'), script[1])
    const child = Bun.spawn([process.execPath, '--preload', './network.ts', 'fetch.ts'], {
      cwd: dir,
      env: { ...process.env, TARGETARCH: 'amd64', CLAUDE_VERSION: '1', CODEX_VERSION: '1', AGY_VERSION: '1.0.0' },
      stdout: 'ignore',
      stderr: 'pipe'
    })
    expect(await new Response(child.stderr).text()).toContain('expected agy 1.0.0, but Google now publishes 9.9.9')
    expect(await child.exited).toBe(1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// Docker gives a new named volume the owner of the directory it covers. A
// bind mount it has to create belongs to root on Linux, where the server's
// user could then not store a single sign-in.
test('compose keeps the sign-ins in a named volume', async () => {
  const compose = parse(await Bun.file(path.resolve(import.meta.dir, '../compose.yaml')).text())
  const mounts: string[] = compose.services.rialto.volumes
  expect(mounts.filter((mount) => mount.includes(':/data'))).toEqual(['rialto_data:/data'])
  expect(Object.keys(compose.volumes)).toContain('rialto_data')
})
