import * as core from '@actions/core'
import {
  pruneJobs,
  prunePods,
  pruneSecrets,
  stopJobContainerProcesses
} from '../k8s'
import { getJobPodName } from './constants'

export async function cleanupJob(): Promise<void> {
  // Deleting the pod signals the job container and the service containers at
  // the same time. Stop the job's processes first, so a step still running
  // after a cancel does not see its database shut down under it.
  try {
    await stopJobContainerProcesses(getJobPodName())
  } catch (err) {
    core.warning(
      `Failed to stop processes in the job container before cleanup: ${err}`
    )
  }
  // Stop Job controllers and their pods before pruning standalone pods.
  await pruneJobs()
  await Promise.all([prunePods(), pruneSecrets()])
}
