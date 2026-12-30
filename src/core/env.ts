/**
 * Process-environment parsing shared by the logger and the server entry.
 */
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'

/** An environment variable's trimmed value; undefined when unset or blank. */
export const readEnv = (name: string): string | undefined => {
  const value = process.env[name]
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

/**
 * True only when NODE_ENV says so explicitly. Anything else, unset included,
 * is treated as production, so forgetting to set it can only make Rialto
 * stricter.
 */
export const isDevelopmentOrTest = (): boolean => {
  const mode = readEnv('NODE_ENV')
  return mode === 'development' || mode === 'test'
}

// RIALTO_HOME_DIR exists for the test preload: os.homedir() ignores a $HOME
// changed after start-up.
const pinnedHome = readEnv('RIALTO_HOME_DIR')
export const HOME_DIR = pinnedHome === undefined ? path.join(os.homedir(), '.rialto') : pinnedHome

/** Where the rotating log files are written. */
export const LOG_DIR = path.join(HOME_DIR, 'logs')

// Every field falls back on a bad value: a typo in LOG_LEVEL must not stop
// the server from starting.
const LoggerEnvSchema = z.object({
  LOG: z.stringbool().catch(true).describe('Whether lines are also written to LOG_DIR'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).catch('info'),
  LOG_MAX_MB: z.coerce.number().positive().catch(10),
  LOG_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).catch(14)
})

const DEFAULT_LOGGER_ENV: z.infer<typeof LoggerEnvSchema> = {
  LOG: true,
  LOG_LEVEL: 'info',
  LOG_MAX_MB: 10,
  LOG_RETENTION_DAYS: 14
}

export const readLoggerEnv = (): z.infer<typeof LoggerEnvSchema> => {
  const parsed = LoggerEnvSchema.safeParse(process.env)
  return parsed.success ? parsed.data : DEFAULT_LOGGER_ENV
}

const PortSchema = z.coerce.number().int().min(1).max(65535)
const DEFAULT_PORT = 3456

/** A malformed PORT throws: listening somewhere else would look like an outage. */
export const readPort = (): number => {
  const raw = readEnv('PORT')
  if (raw === undefined) return DEFAULT_PORT
  const parsed = PortSchema.safeParse(raw)
  if (!parsed.success) throw new Error(`PORT must be a number from 1 to 65535, got "${raw}"`)
  return parsed.data
}
