import { claudeCliProvider } from '../providers/claude-cli'
import type { HarnessAdapter } from './types'

export const claudeAdapter: HarnessAdapter = claudeCliProvider.toHarnessAdapter()
