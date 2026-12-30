import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { readLoggerEnv } from '@/core/env'
import { createLogFile } from '@/core/log-file'
import dayjs from '@/lib/dayjs'
import { withEnv } from './env-vars'

const state = { dir: '' }
beforeEach(() => {
  state.dir = path.join(mkdtempSync(path.join(tmpdir(), 'rialto-log-')), 'logs')
})
afterEach(() => rmSync(path.dirname(state.dir), { recursive: true, force: true }))

const nameOf = (seq = 0): string => `${dayjs().format('YYYY-MM-DD')}${seq === 0 ? '' : `-${seq}`}.log`
const read = (seq = 0): string => readFileSync(path.join(state.dir, nameOf(seq)), 'utf8')
const numbered = (count: number): string[] => Array.from({ length: count }, (_, index) => `line ${index}\n`)

/** Appends that finish only when they are told to. */
const createSlowDisk = () => {
  const writes: { text: string; finish: () => void }[] = []
  const append = (file: string, text: string): Promise<void> =>
    new Promise((resolve) => {
      const finish = (): void => {
        appendFileSync(file, text)
        resolve()
      }
      writes.push({ text, finish })
    })
  return { writes, append }
}

describe('the log file', () => {
  test('has every line once and in order after a flush', async () => {
    const log = createLogFile({ dir: state.dir, maxBytes: 1_000_000 })
    const lines = numbered(500)
    for (const line of lines) log.write(line)
    await log.flush()
    expect(read()).toBe(lines.join(''))
    log.write('one more\n')
    await log.flush()
    expect(read()).toBe(`${lines.join('')}one more\n`)
  })

  test('writing does not wait for the disk, and what comes meanwhile is one append', async () => {
    const { writes, append } = createSlowDisk()
    const log = createLogFile({ dir: state.dir, maxBytes: 1_000_000, append })
    for (const line of ['a\n', 'b\n', 'c\n']) log.write(line)
    expect(writes.map(({ text }) => text)).toEqual(['a\n'])
    const flushed = log.flush()
    writes[0].finish()
    await Bun.sleep(0)
    expect(writes.map(({ text }) => text)).toEqual(['a\n', 'b\nc\n'])
    writes[1].finish()
    await flushed
    expect(read()).toBe('a\nb\nc\n')
  })

  test('continues in a numbered file once it is full, also after a restart', async () => {
    const first = createLogFile({ dir: state.dir, maxBytes: 10 })
    for (const line of ['12345\n', '1234\n', 'next\n']) first.write(line)
    await first.flush()
    expect(readdirSync(state.dir).sort()).toEqual([nameOf(1), nameOf()].sort())
    expect(read(1)).toBe('1234\nnext\n')

    const second = createLogFile({ dir: state.dir, maxBytes: 10 })
    second.write('full\n')
    await second.flush()
    expect(read(2)).toBe('full\n')
  })

  describe('retention', () => {
    const daysAgo = (days: number, suffix = ''): string =>
      `${dayjs().subtract(days, 'day').format('YYYY-MM-DD')}${suffix}.log`
    const OLD = [daysAgo(4), daysAgo(4, '-12'), daysAgo(400)]
    const KEPT = [daysAgo(3), daysAgo(1, '-2'), 'notes.log', `old-${daysAgo(9)}`, `${daysAgo(9)}.gz`]
    const fill = (): void => {
      mkdirSync(state.dir, { recursive: true })
      for (const name of [...OLD, ...KEPT]) writeFileSync(path.join(state.dir, name), 'x')
    }

    test('files past it are deleted with the first line of a day, and nothing else is', async () => {
      fill()
      // Has the name of an old file, but cannot be deleted like one.
      mkdirSync(path.join(state.dir, daysAgo(500)))
      const log = createLogFile({ dir: state.dir, maxBytes: 100, retentionDays: 3 })
      expect(readdirSync(state.dir)).toContain(OLD[0])
      log.write('today\n')
      await log.flush()
      expect(readdirSync(state.dir).sort()).toEqual([...KEPT, daysAgo(500), nameOf()].sort())
      expect(read()).toBe('today\n')
    })

    test('without one, everything is kept', async () => {
      fill()
      const log = createLogFile({ dir: state.dir, maxBytes: 100 })
      log.write('today\n')
      await log.flush()
      expect(readdirSync(state.dir).sort()).toEqual([...OLD, ...KEPT, nameOf()].sort())
    })

    test('LOG_RETENTION_DAYS is 14 unless it is a whole number of days', async () => {
      const cases: [string | undefined, number][] = [
        [undefined, 14],
        ['', 14],
        ['0', 14],
        ['1.5', 14],
        ['two weeks', 14],
        ['30', 30]
      ]
      for (const [value, days] of cases) {
        await withEnv({ LOG_RETENTION_DAYS: value }, () => expect(readLoggerEnv().LOG_RETENTION_DAYS).toBe(days))
      }
    })
  })

  test('the directory is created for the first line, not before', async () => {
    const log = createLogFile({ dir: state.dir, maxBytes: 100 })
    await log.flush()
    log.flushSync()
    expect(existsSync(state.dir)).toBe(false)
  })

  test('at the exit, what was not written yet is, without waiting', () => {
    const { append } = createSlowDisk()
    const log = createLogFile({ dir: state.dir, maxBytes: 1_000_000, append })
    for (const line of numbered(3)) log.write(line)
    log.flushSync()
    expect(read()).toBe(numbered(3).join(''))
  })

  test('a disk that cannot keep up costs the newest lines, not the order or the memory', async () => {
    const { writes, append } = createSlowDisk()
    const log = createLogFile({ dir: state.dir, maxBytes: 1_000_000, append, maxWaitingChars: 20 })
    for (const line of numbered(5)) log.write(line)
    // Nothing may overtake the append of line 0, which is still under way.
    expect(existsSync(path.join(state.dir, nameOf()))).toBe(false)
    writes[0].finish()
    await Bun.sleep(0)
    log.write('later\n')
    writes[1].finish()
    await Bun.sleep(0)
    writes[2].finish()
    await log.flush()
    expect(read()).toBe('line 0\nline 1\nline 2\nlater\n')
  })

  test('an oversized line keeps its place and does not stop the ones after it', async () => {
    const log = createLogFile({ dir: state.dir, maxBytes: 1_000_000, maxWaitingChars: 20 })
    const oversized = `${'x'.repeat(50)}\n`
    log.write(oversized)
    log.write('small\n')
    await log.flush()
    expect(read()).toBe(`${oversized}small\n`)
    // The same while an append is under way.
    log.write('before\n')
    log.write(oversized)
    await log.flush()
    log.write('after\n')
    await log.flush()
    expect(read()).toBe(`${oversized}small\nbefore\n${oversized}after\n`)
  })

  test('a disk that refuses does not throw', async () => {
    const blocked = path.dirname(state.dir)
    writeFileSync(path.join(blocked, 'file'), '')
    const log = createLogFile({ dir: path.join(blocked, 'file'), maxBytes: 100 })
    log.write('lost\n')
    await log.flush()
    log.write('lost\n')
    log.flushSync()
  })
})

/** The real logger, in a process that ends in one of several ways. */
describe('the last lines before a process ends', () => {
  const run = async (ending: string): Promise<string[]> => {
    const home = path.dirname(state.dir)
    const root = path.resolve(import.meta.dir, '../..')
    const code = `import { flushLogs, logger } from '@/logger'
for (const n of [0, 1, 2, 3, 4]) logger.info({ n }, 'line')
${ending}`
    const child = Bun.spawn([process.execPath, '-e', code], {
      cwd: root,
      env: { ...process.env, RIALTO_HOME_DIR: home, LOG: 'true', LOG_LEVEL: 'info' },
      stdout: 'ignore',
      stderr: 'ignore'
    })
    await child.exited
    return read().trim().split('\n')
  }

  test.each([
    ['process.exit', 'process.exit(0)'],
    ['an uncaught error', "throw new Error('crash')"],
    ['nothing left to do', '']
  ])('are kept: %s', async (_, ending) => {
    const numbers = (await run(ending)).map((line) => JSON.parse(line).n)
    expect([...new Set(numbers)].sort()).toEqual([0, 1, 2, 3, 4])
  })

  test('are there exactly once after a flush, as before a shutdown', async () => {
    const lines = (await run('await flushLogs()\nprocess.exit(0)')).map((line) => JSON.parse(line))
    expect(lines).toMatchObject([0, 1, 2, 3, 4].map((n) => ({ level: 'info', n, msg: 'line' })))
    expect(Object.keys(lines[0])).toEqual(['level', 'time', 'timestamp', 'n', 'msg'])
  })
})
