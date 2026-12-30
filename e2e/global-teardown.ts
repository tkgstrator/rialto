import { cleanupOwnedE2eHome } from './home-guard'

export default function globalTeardown(): void {
  cleanupOwnedE2eHome()
}
