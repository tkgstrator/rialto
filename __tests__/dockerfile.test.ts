import { expect, test } from 'bun:test'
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

// Docker gives a new named volume the owner of the directory it covers. A
// bind mount it has to create belongs to root on Linux, where the server's
// user could then not store a single sign-in.
test('compose keeps the sign-ins in a named volume', async () => {
  const compose = parse(await Bun.file(path.resolve(import.meta.dir, '../compose.yaml')).text())
  const mounts: string[] = compose.services.rialto.volumes
  expect(mounts.filter((mount) => mount.includes(':/data'))).toEqual(['rialto_data:/data'])
  expect(Object.keys(compose.volumes)).toContain('rialto_data')
})
