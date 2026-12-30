import { agyCliProvider } from '../providers/agy-cli'
import type { HarnessAdapter } from './types'

export const agyAdapter: HarnessAdapter = agyCliProvider.toHarnessAdapter()
