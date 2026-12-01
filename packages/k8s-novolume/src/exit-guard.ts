import * as core from '@actions/core'

/**
 * Exits 1 if the event loop drains before the hook called process.exit.
 * Every command path ends in an explicit process.exit, so reaching
 * beforeExit means an awaited promise never settled, such as an exec whose
 * stream went away. Without this guard Node exits 0 and the runner reports
 * the step as successful.
 */
export function exitNonZeroIfLoopDrains(): void {
  process.once('beforeExit', () => {
    core.error(
      'The hook finished without a result: an awaited operation never completed. Failing the command.'
    )
    process.exit(1)
  })
}
