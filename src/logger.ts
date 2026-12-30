/**
 * Shared pino logger. Verbosity is controlled solely by LOG_LEVEL; file output
 * by LOG. No content-based filtering — a plain configured pino instance.
 *
 * `logger.child({ reqId })` groups the lines of one request.
 */
import { appendFileSync, existsSync, mkdirSync, statSync } from 'node:fs'
import path from 'node:path'
import pino from 'pino'
import pinoPretty from 'pino-pretty'
import { LOG_DIR, readLoggerEnv } from '@/core/env'
import { describeError } from '@/core/redact'
import dayjs from '@/lib/dayjs'

const env = readLoggerEnv()
const logMaxBytes = env.LOG_MAX_MB * 1024 * 1024

const SIMPLE_REDACT_KEYS = [
  'authorization',
  'Authorization',
  'apiKey',
  'api_key',
  'accessToken',
  'access_token',
  'refreshToken',
  'refresh_token',
  'token',
  'secret',
  'secretEnc',
  'password',
  'cookie',
  'Cookie'
]

const REDACT_PATHS = [
  ...SIMPLE_REDACT_KEYS.flatMap((key) => [key, `*.${key}`, `*.*.${key}`, `*.*.*.${key}`, `*.*.*.*.${key}`]),
  'headers["x-api-key"]',
  'headers["set-cookie"]',
  'headers["x-goog-api-key"]',
  'req.headers.authorization',
  'req.headers.Authorization',
  'req.headers.cookie',
  'req.headers.Cookie',
  'req.headers["x-api-key"]',
  'req.headers["set-cookie"]',
  'data.headers.authorization',
  'data.headers.Authorization',
  'data.headers.cookie',
  'data.headers.Cookie',
  'data.headers["x-api-key"]',
  'data.headers["set-cookie"]'
]

// Size-based rotation on top of the daily cadence. When the active file
// grows past LOG_MAX_MB, subsequent writes go to `YYYY-MM-DD-N.log`
// with an incrementing suffix, so a single busy day produces a series
// of digestible files instead of one multi-hundred-MB blob. A restart
// mid-day resumes at the highest existing suffix.
const rotationState = {
  date: '',
  seq: 0,
  bytes: 0
}

const rotationPath = (date: string, seq: number): string => {
  const suffix = seq === 0 ? '' : `-${seq}`
  // The directory (~/.rialto/logs) already scopes these files to Rialto,
  // so the name itself only needs the date.
  return path.join(LOG_DIR, `${date}${suffix}.log`)
}

const lastRotation = (date: string, seq = 0): number =>
  existsSync(rotationPath(date, seq + 1)) ? lastRotation(date, seq + 1) : seq

// The log directory is created on the first line actually written to disk,
// not at import time, so LOG=false leaves no empty logs/ directory behind.
const ensureRotationForDate = (date: string): void => {
  if (date === rotationState.date) return
  try {
    mkdirSync(LOG_DIR, { recursive: true })
  } catch {
    /* logging must never throw */
  }
  rotationState.date = date
  rotationState.seq = lastRotation(date)
  try {
    rotationState.bytes = statSync(rotationPath(date, rotationState.seq)).size
  } catch {
    rotationState.bytes = 0
  }
}

const fileStream = {
  write(line: string): void {
    if (!env.LOG) return
    const date = dayjs().format('YYYY-MM-DD')
    ensureRotationForDate(date)
    if (rotationState.bytes + line.length > logMaxBytes) {
      rotationState.seq++
      rotationState.bytes = 0
    }
    try {
      appendFileSync(rotationPath(rotationState.date, rotationState.seq), line)
      rotationState.bytes += line.length
    } catch {
      /* logging must never throw */
    }
  }
}

// The file stays raw JSON, one object per line; only the console is
// prettified. `time` is epoch ms from our timestamp hook; translateTime
// renders it readably and `timestamp` (the redundant ISO field) is dropped.
const consoleStream = pinoPretty({
  colorize: true,
  translateTime: 'SYS:standard',
  ignore: 'timestamp'
})

const combinedStream = {
  write(line: string): void {
    fileStream.write(line)
    consoleStream.write(line)
  }
}

export const logger = pino(
  {
    level: env.LOG_LEVEL,
    base: null,
    messageKey: 'msg',
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    // REDACT_PATHS goes by field name; an error's text needs reading.
    serializers: { err: (err: unknown) => (err instanceof Error ? describeError(err) : err) },
    formatters: {
      level: (label) => ({ level: label })
    },
    timestamp: () => {
      const now = dayjs()
      return `,"time":${now.valueOf()},"timestamp":"${now.toISOString()}"`
    }
  },
  combinedStream
)
