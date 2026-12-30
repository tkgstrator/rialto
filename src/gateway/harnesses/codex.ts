import { codexCliProvider } from '../providers/codex-cli'
import type { HarnessAdapter } from './types'

export const codexAdapter: HarnessAdapter = codexCliProvider.toHarnessAdapter()
