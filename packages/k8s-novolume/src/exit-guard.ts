import * as core from '@actions/core'

/**
 * Exits 1 if the event loop drains before the hook called process.exit.
 * The caller must end each successful path with process.exit. A drained loop
 * then means an awaited promise did not settle, such as an exec whose stream
 * went away.
 */
export function exitNonZeroIfLoopDrains(): void {
  process.once('beforeExit', () => {
    core.error(
      'The hook finished without a result: an awaited operation never completed. Failing the command.'
    )
    process.exit(1)
  })
}
