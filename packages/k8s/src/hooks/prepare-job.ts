import * as core from '@actions/core'
import * as k8s from '@kubernetes/client-node'
import {
  JobContainerInfo,
  ContextPorts,
  PrepareJobArgs,
  writeToResponseFile,
  ServiceContainerInfo
} from 'hooklib'
import path from 'path'
import * as fs from 'fs'
import {
  containerPorts,
  createPod,
  isPodContainerAlpine,
  pruneJobs,
  prunePods,
  waitForPodPhases,
  getPrepareJobTimeoutSeconds
} from '../k8s'
import {
  containerVolumes,
  DEFAULT_CONTAINER_ENTRY_POINT,
  DEFAULT_CONTAINER_ENTRY_POINT_ARGS,
  formatError,
  generateContainerName,
  mergeContainerWithOptions,
  readExtensionFromFile,
  PodPhase,
  fixArgs
} from '../k8s/utils'
import {
  CONTAINER_EXTENSION_PREFIX,
  EXTERNALS_VOLUME_SUBPATH,
  JOB_CONTAINER_NAME
} from './constants'

export async function prepareJob(
  args: PrepareJobArgs,
  responseFile
): Promise<void> {
  if (!args.container) {
    throw new Error('Job Container is required.')
  }

  // Wait for previous workloads to stop before touching the shared filesystem.
  await pruneJobs()
  await prunePods()

  const extension = readExtensionFromFile()
  const externalsPath = args.container.systemMountVolumes.find(
    volume => volume.targetVolumePath === '/__e'
  )?.sourceVolumePath
  if (!externalsPath) {
    throw new Error(
      'Job container systemMountVolumes must include a sourceVolumePath for /__e'
    )
  }
  await copyExternalsToRoot(externalsPath)

  let container: k8s.V1Container | undefined = undefined
  if (args.container?.image) {
    container = createContainerSpec(
      args.container,
      JOB_CONTAINER_NAME,
      true,
      extension
    )
  }

  let services: k8s.V1Container[] = []
  let serviceNames: string[] = []
  if (args.services?.length) {
    const occurrences = new Map<string, number>()
    for (const s of args.services) {
      const base = generateContainerName(s.image)
      occurrences.set(base, (occurrences.get(base) || 0) + 1)
    }

    const indices = new Map<string, number>()
    services = args.services.map(service => {
      const base = generateContainerName(service.image)
      const total = occurrences.get(base) || 0
      const idx = indices.get(base) || 0

      let name: string
      if (total > 1) {
        name = `${base}-${idx}`
      } else {
        name = base
      }

      indices.set(base, idx + 1)
      serviceNames.push(name)
      return createContainerSpec(service, name, false, extension)
    })
  }

  if (!container && !services?.length) {
    throw new Error('No containers exist, skipping hook invocation')
  }

  let createdPod: k8s.V1Pod | undefined = undefined
  try {
    createdPod = await createPod(
      container,
      services,
      args.container.registry,
      extension
    )
  } catch (err) {
    await prunePods()
    const message = formatError(err)
    core.debug(`createPod failed: ${message}`)
    throw new Error(`failed to create job pod: ${message}`)
  }

  if (!createdPod?.metadata?.name) {
    throw new Error('created pod should have metadata.name')
  }
  core.debug(
    `Job pod created, waiting for it to come online ${createdPod?.metadata?.name}`
  )

  try {
    await waitForPodPhases(
      createdPod.metadata.name,
      new Set([PodPhase.RUNNING]),
      new Set([PodPhase.PENDING]),
      getPrepareJobTimeoutSeconds()
    )
  } catch (err) {
    await prunePods()
    throw new Error(`pod failed to come online with error: ${formatError(err)}`)
  }

  core.debug('Job pod is ready for traffic')

  let isAlpine = false
  try {
    isAlpine = await isPodContainerAlpine(
      createdPod.metadata.name,
      JOB_CONTAINER_NAME
    )
  } catch (err) {
    const message = formatError(err)
    core.debug(`Failed to determine if the pod is alpine: ${message}`)
    throw new Error(`failed to determine if the pod is alpine: ${message}`)
  }
  core.debug(`Setting isAlpine to ${isAlpine}`)
  generateResponseFile(responseFile, args, createdPod, isAlpine, serviceNames)
}

function generateResponseFile(
  responseFile: string,
  args: PrepareJobArgs,
  appPod: k8s.V1Pod,
  isAlpine: boolean,
  serviceNames?: string[]
): void {
  if (!appPod.metadata?.name) {
    throw new Error('app pod must have metadata.name specified')
  }
  const response = {
    state: {
      jobPod: appPod.metadata.name
    },
    context: {},
    isAlpine
  }

  const mainContainer = appPod.spec?.containers?.find(
    c => c.name === JOB_CONTAINER_NAME
  )
  if (mainContainer) {
    const mainContainerContextPorts: ContextPorts = {}
    if (mainContainer?.ports) {
      for (const port of mainContainer.ports) {
        if (port.containerPort && port.hostPort) {
          mainContainerContextPorts[port.containerPort.toString()] =
            port.hostPort.toString()
        }
      }
    }

    response.context['container'] = {
      image: mainContainer.image,
      ports: mainContainerContextPorts
    }
  }

  if (args.services?.length) {
    const serviceContainerNames =
      serviceNames && serviceNames.length
        ? serviceNames
        : args.services?.map(s => generateContainerName(s.image)) || []

    response.context['services'] = appPod?.spec?.containers
      ?.filter(c => serviceContainerNames.includes(c.name))
      .map(c => {
        const ctxPorts: ContextPorts = {}
        if (c.ports?.length) {
          for (const port of c.ports) {
            if (port.containerPort && port.hostPort) {
              ctxPorts[port.containerPort.toString()] = port.hostPort.toString()
            }
          }
        }

        return {
          image: c.image,
          ports: ctxPorts
        }
      })
  }

  writeToResponseFile(responseFile, JSON.stringify(response))
}

async function copyExternalsToRoot(sourcePath: string): Promise<void> {
  const workspace = process.env['RUNNER_WORKSPACE']
  if (!workspace) {
    throw new Error('RUNNER_WORKSPACE is not set')
  }
  const workRoot = path.dirname(workspace)
  const destination = path.join(workRoot, EXTERNALS_VOLUME_SUBPATH)
  const tempRoot = path.dirname(destination)
  // The runner creates _temp; reject a substituted parent instead of following it.
  if (!(await fs.promises.lstat(tempRoot)).isDirectory()) {
    throw new Error('Runner _temp must be a directory, not a symlink or file')
  }
  // No workflow pods may be running while this same-filesystem staging tree
  // exists. mkdtemp creates a new, private directory, not a workflow-owned one.
  const stagingRoot = await fs.promises.mkdtemp(
    path.join(tempRoot, '.externals-')
  )
  try {
    const stagedExternals = path.join(stagingRoot, 'externals')
    // Resolve the source directory itself, but retain links inside the tree so
    // executables such as npm still resolve modules relative to their targets.
    const resolvedSource = await fs.promises.realpath(sourcePath)
    await fs.promises.cp(resolvedSource, stagedExternals, {
      recursive: true,
      verbatimSymlinks: true,
      force: false,
      errorOnExist: true
    })

    // rm unlinks symlinks rather than following them; never copy into the old tree.
    await fs.promises.rm(destination, { recursive: true, force: true })
    await fs.promises.rename(stagedExternals, destination)
  } finally {
    await fs.promises.rm(stagingRoot, { recursive: true, force: true })
  }
}

export function createContainerSpec(
  container: JobContainerInfo | ServiceContainerInfo,
  name: string,
  jobContainer = false,
  extension?: k8s.V1PodTemplateSpec
): k8s.V1Container {
  if (!container.entryPoint && jobContainer) {
    container.entryPoint = DEFAULT_CONTAINER_ENTRY_POINT
    container.entryPointArgs = DEFAULT_CONTAINER_ENTRY_POINT_ARGS
  }

  const podContainer = {
    name,
    image: container.image,
    ports: containerPorts(container)
  } as k8s.V1Container
  if (container['workingDirectory']) {
    podContainer.workingDir = container['workingDirectory']
  }

  if (container.entryPoint) {
    podContainer.command = [container.entryPoint]
  }

  if (container.entryPointArgs && container.entryPointArgs.length > 0) {
    podContainer.args = fixArgs(container.entryPointArgs)
  }

  podContainer.env = []
  for (const [key, value] of Object.entries(
    container['environmentVariables'] || {}
  )) {
    if (value && key !== 'HOME') {
      podContainer.env.push({ name: key, value: value })
    }
  }

  podContainer.env.push({
    name: 'GITHUB_ACTIONS',
    value: 'true'
  })

  if (!('CI' in (container['environmentVariables'] || {}))) {
    podContainer.env.push({
      name: 'CI',
      value: 'true'
    })
  }

  podContainer.volumeMounts = containerVolumes(
    container['userMountVolumes'],
    jobContainer
  )

  if (!extension) {
    return podContainer
  }

  const from = extension.spec?.containers?.find(
    c => c.name === CONTAINER_EXTENSION_PREFIX + name
  )

  if (from) {
    mergeContainerWithOptions(podContainer, from)
  }

  return podContainer
}
