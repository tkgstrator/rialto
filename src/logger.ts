/**
 * Shared pino logger. Verbosity is controlled solely by LOG_LEVEL; file output
 * by LOG. No content-based filtering — a plain configured pino instance.
 *
 * `logger.child({ reqId })` groups the lines of one request.
 */
import pino from 'pino'
import pinoPretty from 'pino-pretty'
import { LOG_DIR, readLoggerEnv } from '@/core/env'
import { createLogFile } from '@/core/log-file'
import { describeError } from '@/core/redact'
import dayjs from '@/lib/dayjs'

const env = readLoggerEnv()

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

const logFile = createLogFile({
  dir: LOG_DIR,
  maxBytes: env.LOG_MAX_MB * 1024 * 1024,
  retentionDays: env.LOG_RETENTION_DAYS
})
// Whatever ends the process, the lines that led up to it are kept.
process.once('exit', logFile.flushSync)

/** Resolves once every line logged so far is in its file. */
export const flushLogs = logFile.flush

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
    if (env.LOG) logFile.write(line)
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
