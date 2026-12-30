/**
 * The log on disk: one file per day, continued in `YYYY-MM-DD-N.log` when it
 * grows too large.
 *
 * Lines are queued and appended in the background, since a request must not
 * wait for the disk. What arrives during one append goes into the next, so a
 * busy server makes fewer, larger writes. Lines reach the disk in the order
 * they came. Logging never throws. Files past their retention are deleted when
 * a new day's file is begun.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { appendFile } from 'node:fs/promises'
import path from 'node:path'
import dayjs from '@/lib/dayjs'

// Reached only when the disk cannot keep up. Lines beyond it are dropped.
const MAX_WAITING_CHARS = 8 * 1024 * 1024

export interface LogFileOptions {
  dir: string
  maxBytes: number
  /** How many days before today are kept. Everything is, when left out. */
  retentionDays?: number
  append?: (file: string, text: string) => Promise<void>
  maxWaitingChars?: number
}

export interface LogFile {
  write: (line: string) => void
  /** Resolves once everything queued so far is on disk. */
  flush: () => Promise<void>
  /**
   * For the `exit` event, where nothing asynchronous finishes any more. An
   * append under way may have been completed or not, so it is repeated: a
   * line that is there twice is better than a last one that is missing.
   */
  flushSync: () => void
}

interface Chunk {
  file: string
  text: string
}

/** One chunk per file, in the order the lines came. */
const toChunks = (lines: Chunk[]): Chunk[] => {
  const byFile = new Map<string, string[]>()
  for (const { file, text } of lines) {
    const texts = byFile.get(file)
    if (texts === undefined) byFile.set(file, [text])
    else texts.push(text)
  }
  return [...byFile].map(([file, texts]) => ({ file, text: texts.join('') }))
}

const appendChunksSync = (chunks: Chunk[]): void => {
  for (const { file, text } of chunks) {
    try {
      appendFileSync(file, text)
    } catch {
      /* logging must never throw */
    }
  }
}

// Only the names given below: whatever else is in the directory is not ours.
const LOG_FILE_NAME = /^(\d{4}-\d{2}-\d{2})(?:-\d+)?\.log$/

/**
 * Goes by the date in the name, which a copy or a restored backup keeps.
 * Synchronous, like the rest of starting a day: it is once a day, over a
 * short directory.
 */
const deleteExpired = (dir: string, today: string, retentionDays: number): void => {
  const oldestKept = dayjs(today).subtract(retentionDays, 'day').format('YYYY-MM-DD')
  try {
    for (const name of readdirSync(dir)) {
      const match = LOG_FILE_NAME.exec(name)
      if (match === null || match[1] >= oldestKept) continue
      try {
        unlinkSync(path.join(dir, name))
      } catch {
        /* one that cannot be deleted must not keep the others */
      }
    }
  } catch {
    /* logging must never throw */
  }
}

/**
 * Names the file each line belongs to. Size-based rotation on top of the
 * daily cadence, so a single busy day produces a series of digestible files
 * instead of one multi-hundred-MB blob. A restart mid-day resumes at the
 * highest existing suffix.
 */
const createRotation = (dir: string, maxBytes: number, retentionDays: number | undefined) => {
  const state = { date: '', seq: 0, bytes: 0 }

  // The directory (~/.rialto/logs) already scopes these files to Rialto, so
  // the name itself only needs the date.
  const fileOf = (date: string, seq: number): string => path.join(dir, `${date}${seq === 0 ? '' : `-${seq}`}.log`)

  const lastSeq = (date: string, seq = 0): number => (existsSync(fileOf(date, seq + 1)) ? lastSeq(date, seq + 1) : seq)

  const startDay = (date: string): void => {
    // Created for the first line actually written, not at import time, so
    // LOG=false leaves no empty logs/ directory behind.
    try {
      mkdirSync(dir, { recursive: true })
    } catch {
      /* logging must never throw */
    }
    if (retentionDays !== undefined) deleteExpired(dir, date, retentionDays)
    state.date = date
    state.seq = lastSeq(date)
    try {
      state.bytes = statSync(fileOf(date, state.seq)).size
    } catch {
      state.bytes = 0
    }
  }

  return (line: string): string => {
    const date = dayjs().format('YYYY-MM-DD')
    if (date !== state.date) startDay(date)
    if (state.bytes + line.length > maxBytes) {
      state.seq += 1
      state.bytes = 0
    }
    state.bytes += line.length
    return fileOf(state.date, state.seq)
  }
}

export const createLogFile = ({
  dir,
  maxBytes,
  retentionDays,
  append = appendFile,
  maxWaitingChars = MAX_WAITING_CHARS
}: LogFileOptions): LogFile => {
  const fileFor = createRotation(dir, maxBytes, retentionDays)
  const state: { waiting: Chunk[]; waitingChars: number; writing: Chunk[]; draining: Promise<void> | null } = {
    waiting: [],
    waitingChars: 0,
    writing: [],
    draining: null
  }

  const takeWaiting = (): Chunk[] => {
    const chunks = toChunks(state.waiting)
    state.waiting = []
    state.waitingChars = 0
    return chunks
  }

  const drain = async (): Promise<void> => {
    for (; state.waiting.length > 0; ) {
      state.writing = takeWaiting()
      for (const { file, text } of [...state.writing]) {
        try {
          await append(file, text)
        } catch {
          /* logging must never throw */
        }
        state.writing.shift()
      }
    }
    state.draining = null
  }

  return {
    write: (line) => {
      const isOverflowing = state.waitingChars + line.length > maxWaitingChars
      // An append under way cannot be waited for here, and writing past it
      // would put lines out of order. So the newest line is lost rather than
      // the memory filled. A single oversized line may still wait its turn.
      if (isOverflowing && state.waiting.length > 0) return
      state.waiting.push({ file: fileFor(line), text: line })
      state.waitingChars += line.length
      if (state.draining !== null) return
      if (isOverflowing) appendChunksSync(takeWaiting())
      // With nothing to write, `drain` ends before its promise is assigned
      // here, which would leave `draining` set for good.
      if (state.waiting.length > 0) state.draining = drain()
    },
    flush: () => (state.draining === null ? Promise.resolve() : state.draining),
    flushSync: () => {
      const chunks = [...state.writing, ...takeWaiting()]
      state.writing = []
      appendChunksSync(chunks)
    }
  }
}
