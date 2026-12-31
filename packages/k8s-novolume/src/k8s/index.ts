import * as core from '@actions/core'
import * as path from 'path'
import { spawn } from 'child_process'
import * as k8s from '@kubernetes/client-node'
import tar from 'tar-fs'
import * as fs from 'fs'
import * as stream from 'stream'
import { finished } from 'stream/promises'
import { WritableStreamBuffer } from 'stream-buffers'
import { createHash } from 'crypto'
import type { ContainerInfo, Registry } from 'hooklib'
import {
  getSecretName,
  JOB_CONTAINER_NAME,
  RunnerInstanceLabel
} from '../hooks/constants'
import {
  PodPhase,
  formatError,
  mergePodSpecWithOptions,
  mergeObjectMeta,
  fixArgs,
  listDirAllCommand,
  sleep,
  EXTERNALS_VOLUME_NAME,
  GITHUB_VOLUME_NAME,
  WORK_VOLUME
} from './utils'
import * as shlex from 'shlex'
import { parsePositiveMsEnv, WebSocketHeartbeat } from './heartbeat'
import { pausingWriter } from './backpressure'
import type { HeartbeatWebSocket } from './heartbeat'

const kc = new k8s.KubeConfig()

kc.loadFromDefault()

const k8sApi = kc.makeApiClient(k8s.CoreV1Api)
const k8sBatchV1Api = kc.makeApiClient(k8s.BatchV1Api)
const k8sAuthorizationV1Api = kc.makeApiClient(k8s.AuthorizationV1Api)

const DEFAULT_WAIT_FOR_POD_TIME_SECONDS = 10 * 60 // 10 min

export const requiredPermissions = [
  {
    group: '',
    verbs: ['get', 'list', 'create', 'delete'],
    resource: 'pods',
    subresource: ''
  },
  {
    group: '',
    verbs: ['get', 'create'],
    resource: 'pods',
    subresource: 'exec'
  },
  {
    group: '',
    verbs: ['get', 'list', 'watch'],
    resource: 'pods',
    subresource: 'log'
  },
  {
    group: '',
    verbs: ['create', 'delete', 'get', 'list'],
    resource: 'secrets',
    subresource: ''
  }
]

export async function createJobPod(
  name: string,
  jobContainer?: k8s.V1Container,
  services?: k8s.V1Container[],
  registry?: Registry,
  extension?: k8s.V1PodTemplateSpec
): Promise<k8s.V1Pod> {
  const containers: k8s.V1Container[] = []
  if (jobContainer) {
    containers.push(jobContainer)
  }
  if (services?.length) {
    containers.push(...services)
  }

  const appPod = new k8s.V1Pod()

  appPod.apiVersion = 'v1'
  appPod.kind = 'Pod'

  appPod.metadata = new k8s.V1ObjectMeta()
  appPod.metadata.name = name

  const instanceLabel = new RunnerInstanceLabel()
  appPod.metadata.labels = {
    [instanceLabel.key]: instanceLabel.value
  }
  appPod.metadata.annotations = {}

  appPod.spec = new k8s.V1PodSpec()
  appPod.spec.containers = containers
  appPod.spec.securityContext = {
    fsGroup: 1001
  }

  // Extract working directory from GITHUB_WORKSPACE
  // GITHUB_WORKSPACE is like /__w/repo-name/repo-name
  const githubWorkspace = process.env.GITHUB_WORKSPACE
  const workingDirPath = githubWorkspace?.split('/').slice(-2).join('/') ?? ''

  const initCommands = [
    'mkdir -p /mnt/externals',
    'mkdir -p /mnt/work',
    'mkdir -p /mnt/github',
    'mv /home/runner/externals/* /mnt/externals/'
  ]

  if (workingDirPath) {
    initCommands.push(`mkdir -p /mnt/work/${workingDirPath}`)
  }

  appPod.spec.initContainers = [
    {
      name: 'fs-init',
      image:
        process.env.ACTIONS_RUNNER_IMAGE ||
        'ghcr.io/actions/actions-runner:latest',
      command: ['sh', '-c', initCommands.join(' && ')],
      securityContext: {
        runAsGroup: 1001,
        runAsUser: 1001
      },
      volumeMounts: [
        {
          name: EXTERNALS_VOLUME_NAME,
          mountPath: '/mnt/externals'
        },
        {
          name: WORK_VOLUME,
          mountPath: '/mnt/work'
        },
        {
          name: GITHUB_VOLUME_NAME,
          mountPath: '/mnt/github'
        }
      ]
    }
  ]

  appPod.spec.restartPolicy = 'Never'

  appPod.spec.volumes = [
    {
      name: EXTERNALS_VOLUME_NAME,
      emptyDir: {}
    },
    {
      name: GITHUB_VOLUME_NAME,
      emptyDir: {}
    },
    {
      name: WORK_VOLUME,
      emptyDir: {}
    }
  ]

  if (registry) {
    const secret = await createDockerSecret(registry)
    if (!secret?.metadata?.name) {
      throw new Error(`created secret does not have secret.metadata.name`)
    }
    const secretReference = new k8s.V1LocalObjectReference()
    secretReference.name = secret.metadata.name
    appPod.spec.imagePullSecrets = [secretReference]
  }

  if (extension?.metadata) {
    mergeObjectMeta(appPod, extension.metadata)
  }

  if (extension?.spec) {
    mergePodSpecWithOptions(appPod.spec, extension.spec)
  }

  return await k8sApi.createNamespacedPod({
    namespace: namespace(),
    body: appPod
  })
}

export async function createContainerStepPod(
  name: string,
  container: k8s.V1Container,
  extension?: k8s.V1PodTemplateSpec
): Promise<k8s.V1Pod> {
  const appPod = new k8s.V1Pod()

  appPod.apiVersion = 'v1'
  appPod.kind = 'Pod'

  appPod.metadata = new k8s.V1ObjectMeta()
  appPod.metadata.name = name

  const instanceLabel = new RunnerInstanceLabel()
  appPod.metadata.labels = {
    [instanceLabel.key]: instanceLabel.value
  }
  appPod.metadata.annotations = {}

  appPod.spec = new k8s.V1PodSpec()
  appPod.spec.containers = [container]

  appPod.spec.restartPolicy = 'Never'

  appPod.spec.volumes = [
    {
      name: EXTERNALS_VOLUME_NAME,
      emptyDir: {}
    },
    {
      name: GITHUB_VOLUME_NAME,
      emptyDir: {}
    },
    {
      name: WORK_VOLUME,
      emptyDir: {}
    }
  ]

  if (extension?.metadata) {
    mergeObjectMeta(appPod, extension.metadata)
  }

  if (extension?.spec) {
    mergePodSpecWithOptions(appPod.spec, extension.spec)
  }

  return await k8sApi.createNamespacedPod({
    namespace: namespace(),
    body: appPod
  })
}

export async function deletePod(name: string): Promise<void> {
  await k8sApi.deleteNamespacedPod({
    name,
    namespace: namespace(),
    gracePeriodSeconds: 0
  })
}

function createWebSocketHeartbeat(): WebSocketHeartbeat {
  const pingPeriodMs = parsePositiveMsEnv(
    process.env.ACTIONS_RUNNER_HEARTBEAT_PERIOD_MS,
    5000
  )
  const pongDeadlineMs = parsePositiveMsEnv(
    process.env.ACTIONS_RUNNER_HEARTBEAT_DEADLINE_MS,
    pingPeriodMs * 12 + 1000
  )
  core.debug(
    `[Heartbeat] Config: pingPeriodMs=${pingPeriodMs}, pongDeadlineMs=${pongDeadlineMs}`
  )
  return new WebSocketHeartbeat(pingPeriodMs, pongDeadlineMs)
}

function startCopyHeartbeat(
  socket: HeartbeatWebSocket,
  reject: (error: Error) => void,
  isComplete: () => boolean
): WebSocketHeartbeat {
  const heartbeat = createWebSocketHeartbeat()
  socket.once('error', reject)
  socket.once('close', () => {
    if (!isComplete()) {
      reject(new Error('Copy WebSocket closed before completion'))
    }
  })
  heartbeat.start(socket, reject)
  return heartbeat
}

export async function execPodStep(
  command: string[],
  podName: string,
  containerName: string,
  stdin?: stream.Readable
): Promise<number> {
  const exec = new k8s.Exec(kc)
  core.debug(
    `[execPodStep] Starting: cmd="${command[0]}" (${command.length} args), pod=${podName}, container=${containerName}`
  )

  command = fixArgs(command)

  const heartbeat = createWebSocketHeartbeat()

  return new Promise<number>((resolve, reject) => {
    core.debug('[execPodStep] About to call exec.exec')
    let ws: HeartbeatWebSocket | null = null
    let statusReceived = false

    exec
      .exec(
        namespace(),
        podName,
        containerName,
        command,
        process.stdout,
        process.stderr,
        stdin ?? null,
        false /* tty */,
        async resp => {
          statusReceived = true
          core.debug(
            `[execPodStep] execPodStep response: ${JSON.stringify(resp)}`
          )

          heartbeat.stop()

          // Close WebSocket and wait for it before resolving/rejecting
          const closeWebSocket = async (): Promise<void> => {
            const socket = ws
            if (
              socket &&
              (socket.readyState === 1 || socket.readyState === 0)
            ) {
              return new Promise<void>(closeResolve => {
                const closeTimeout = setTimeout(() => {
                  core.warning(
                    '[execPodStep] WebSocket close timeout, forcing cleanup'
                  )
                  closeResolve()
                }, 5000)

                socket.once('close', () => {
                  clearTimeout(closeTimeout)
                  core.debug('[execPodStep] WebSocket closed cleanly')
                  closeResolve()
                })
                socket.close()
              })
            }
          }

          if (resp.status === 'Success') {
            core.debug(`[execPodStep] Success, code: ${resp.code}`)
            await closeWebSocket()
            resolve(resp.code || 0)
          } else {
            core.debug(
              `[execPodStep] Failure: ${JSON.stringify({ message: resp?.message, details: resp?.details })}`
            )
            await closeWebSocket()
            reject(new Error(resp?.message || 'execPodStep failed'))
          }
        }
      )
      .then(websocket => {
        core.debug('[execPodStep] exec.exec resolved, ws object received')
        ws = websocket
        if (ws) {
          heartbeat.start(ws, reject)
          // Without a status the command's result is unknown; do not wait forever.
          const rejectWithoutStatus = (): void => {
            if (!statusReceived) {
              heartbeat.stop()
              reject(
                new Error('WebSocket closed before the exec status arrived')
              )
            }
          }
          if (ws.readyState === 3) {
            rejectWithoutStatus()
          } else {
            ws.once('close', rejectWithoutStatus)
          }
        } else {
          core.warning('[Heartbeat] WebSocket is null, heartbeat not started')
        }
      })
      .catch(async e => {
        heartbeat.stop()
        core.error(`[execPodStep] exec.exec threw error: ${e}`)

        // Close WebSocket before rejecting with timeout protection
        const socket = ws
        if (socket && (socket.readyState === 1 || socket.readyState === 0)) {
          await new Promise<void>(closeResolve => {
            const closeTimeout = setTimeout(() => {
              core.warning(
                '[execPodStep] WebSocket close timeout in error handler'
              )
              closeResolve()
            }, 5000)

            socket.once('close', () => {
              clearTimeout(closeTimeout)
              closeResolve()
            })
            socket.close()
          })
        }

        reject(e)
      })
  })
}

// Hashes command output independent of line order, which differs between
// find implementations.
export function hashSortedOutput(output: string): string {
  const sortedOutput =
    output
      .split('\n')
      .filter(line => line.length > 0)
      .sort()
      .join('\n') + '\n'
  return createHash('sha256').update(sortedOutput).digest('hex')
}

// The copy command prints its own listing of the target between these lines.
// The closing line appears only when the listing succeeded.
const COPY_LISTING_MARKER = 'end of copy, listing follows'
const COPY_LISTING_END = 'end of copy listing'

export async function execCalculateOutputHashSorted(
  podName: string,
  containerName: string,
  command: string[]
): Promise<string> {
  const output = await execPodOutput(podName, containerName, command)
  return hashSortedOutput(output)
}

// Runs a command in the pod and returns its stdout. Fails when the command
// does not exit successfully.
export async function execPodOutput(
  podName: string,
  containerName: string,
  command: string[]
): Promise<string> {
  const exec = new k8s.Exec(kc)

  // Keep raw chunks: a multi-byte character can span two of them.
  const chunks: Buffer[] = []
  const outputWriter = new stream.Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.from(chunk))
      cb()
    }
  })

  let socket: HeartbeatWebSocket | undefined
  let heartbeat: WebSocketHeartbeat | undefined
  let completed = false
  try {
    await new Promise<void>((resolve, reject) => {
      exec
        .exec(
          namespace(),
          podName,
          containerName,
          command,
          outputWriter, // capture stdout
          process.stderr,
          null,
          false /* tty */,
          resp => {
            completed = true
            heartbeat?.stop()
            core.debug(`internalExecOutput response: ${JSON.stringify(resp)}`)
            if (resp.status === 'Success') {
              resolve()
            } else {
              core.debug(
                JSON.stringify({
                  message: resp?.message,
                  details: resp?.details
                })
              )
              reject(new Error(resp?.message || 'internalExecOutput failed'))
            }
          }
        )
        .then(ws => {
          socket = ws
          if (completed) {
            ws.close()
          } else {
            heartbeat = startCopyHeartbeat(ws, reject, () => completed)
          }
        })
        .catch(reject)
    })
  } finally {
    completed = true
    heartbeat?.stop()
    socket?.close()
  }

  outputWriter.end()
  return Buffer.concat(chunks).toString('utf8')
}

export async function localCalculateOutputHashSorted(
  commands: string[]
): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const child = spawn(commands[0], commands.slice(1), {
      stdio: ['ignore', 'pipe', 'ignore']
    })

    let output = ''
    child.stdout.on('data', chunk => {
      output += chunk.toString('utf8')
    })
    child.on('error', reject)
    child.on('close', (code: number) => {
      if (code === 0) {
        resolve(hashSortedOutput(output))
      } else {
        reject(new Error(`child process exited with code ${code}`))
      }
    })
  })
}

export async function execCpToPod(
  podName: string,
  runnerPath: string,
  containerPath: string
): Promise<boolean> {
  core.debug(`Copying ${runnerPath} to pod ${podName} at ${containerPath}`)

  // The runner's tree does not change during the copy. Hash it while the copy
  // runs, so the listing the copy command prints can verify it in place.
  const localListing = localCalculateOutputHashSorted([
    'sh',
    '-c',
    listDirAllCommand(runnerPath)
  ]).catch(() => undefined)
  let copyOutput = ''

  let attempt = 0
  while (true) {
    try {
      const exec = new k8s.Exec(kc)
      // Use tar to extract with --no-same-owner to avoid ownership issues.
      // Then use find to fix permissions. The -m flag helps but we also need to fix permissions after.
      const target = shlex.quote(containerPath)
      const command = [
        'sh',
        '-c',
        `mkdir -p ${target} 2>/dev/null; ` +
          `tar xf - --no-same-owner -C ${target} 2>/dev/null; ` +
          `find ${target} -type f -exec chmod u+rw {} + 2>/dev/null; ` +
          `find ${target} -type d -exec chmod u+rwx {} + 2>/dev/null; ` +
          `echo '${COPY_LISTING_MARKER}'; (${listDirAllCommand(containerPath)}) 2>/dev/null && echo '${COPY_LISTING_END}'`
      ]
      const readStream = tar.pack(runnerPath)
      const errStream = new WritableStreamBuffer()
      const outChunks: Buffer[] = []
      const outStream = new stream.Writable({
        write(chunk, _enc, cb) {
          outChunks.push(Buffer.from(chunk))
          cb()
        }
      })
      let completed = false
      let heartbeat: WebSocketHeartbeat | undefined
      let socket: HeartbeatWebSocket | undefined
      try {
        await new Promise((resolve, reject) => {
          exec
            .exec(
              namespace(),
              podName,
              JOB_CONTAINER_NAME,
              command,
              outStream,
              errStream,
              readStream,
              false,
              status => {
                completed = true
                heartbeat?.stop()
                if (errStream.size()) {
                  reject(
                    new Error(
                      `Error from execCpToPod - status: ${status.status}, details: \n ${errStream.getContentsAsString()}`
                    )
                  )
                }
                resolve(status)
              }
            )
            .then(ws => {
              socket = ws
              if (completed) {
                ws.close()
              } else {
                heartbeat = startCopyHeartbeat(ws, reject, () => completed)
              }
            })
            .catch(reject)
        })
      } finally {
        completed = true
        heartbeat?.stop()
        readStream.destroy()
        socket?.close()
      }
      copyOutput = Buffer.concat(outChunks).toString('utf8')
      break
    } catch (error) {
      core.debug(`cpToPod: Attempt ${attempt + 1} failed: ${error}`)
      attempt++
      if (attempt >= 30) {
        throw new Error(
          `cpToPod failed after ${attempt} attempts: ${formatError(error)}`
        )
      }
      await sleep(1000)
    }
  }

  const start = copyOutput.indexOf(`${COPY_LISTING_MARKER}\n`)
  if (start !== -1 && copyOutput.endsWith(`\n${COPY_LISTING_END}\n`)) {
    const listing = copyOutput.slice(
      start + COPY_LISTING_MARKER.length + 1,
      copyOutput.length - COPY_LISTING_END.length - 1
    )
    const want = await localListing
    if (want !== undefined && hashSortedOutput(listing) === want) {
      return true
    }
  }

  let attempts = 15
  const delay = 1000
  for (let i = 0; i < attempts; i++) {
    try {
      const want = await localCalculateOutputHashSorted([
        'sh',
        '-c',
        listDirAllCommand(runnerPath)
      ])

      const got = await execCalculateOutputHashSorted(
        podName,
        JOB_CONTAINER_NAME,
        ['sh', '-c', listDirAllCommand(containerPath)]
      )

      if (got !== want) {
        core.debug(
          `The hash of the directory does not match the expected value; want='${want}' got='${got}'`
        )
        await sleep(delay)
        continue
      }

      return true
    } catch (error) {
      core.debug(`Attempt ${i + 1} failed: ${error}`)
      await sleep(delay)
    }
  }
  // Callers that cache the copy must not trust one that never matched.
  return false
}

// tar-fs rejects a validated link whose target has a '..' after another segment, such as a/../b.
function hasInnerParentSegment(linkname: string): boolean {
  let seen = false
  for (const part of linkname.split(/[/\\]/)) {
    if (part === '..') {
      if (seen) return true
    } else if (part !== '' && part !== '.') {
      seen = true
    }
  }
  return false
}

function isWithinDirectory(dir: string, file: string): boolean {
  const relative = path.relative(dir, file)
  return (
    !path.isAbsolute(relative) &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`)
  )
}

// With fileList, only the paths listed in that pod file are copied. Each line
// must start with the basename of containerPath, as in a full copy's archive.
export async function execCpFromPod(
  podName: string,
  containerPath: string,
  parentRunnerPath: string,
  workspacePathInArchive?: string,
  fileList?: string
): Promise<void> {
  const targetRunnerPath = `${parentRunnerPath}/${path.basename(containerPath)}`
  const workspace = workspacePathInArchive
    ? path.resolve(parentRunnerPath, workspacePathInArchive)
    : undefined
  core.debug(
    `Copying from pod ${podName} ${containerPath} to ${targetRunnerPath}`
  )

  let attempt = 0
  while (true) {
    try {
      // make temporary directory
      const exec = new k8s.Exec(kc)
      const containerPaths = containerPath.split('/')
      const dirname = containerPaths.pop() as string
      const command = [
        'tar',
        'cf',
        '-',
        '-C',
        containerPaths.join('/') || '/',
        ...(fileList ? ['-T', fileList] : [dirname])
      ]
      const writerStream = tar.extract(parentRunnerPath, {
        ignore: (name: string, header: { type: string; linkname: string }) => {
          if (
            !workspace ||
            header.type !== 'symlink' ||
            name === workspace ||
            !isWithinDirectory(workspace, name)
          ) {
            return false
          }
          // A pod-local link must not become a link into the runner filesystem.
          return (
            path.isAbsolute(header.linkname) ||
            hasInnerParentSegment(header.linkname) ||
            !isWithinDirectory(
              workspace,
              path.resolve(path.dirname(name), header.linkname)
            )
          )
        }
      })
      const errStream = new WritableStreamBuffer()
      let socket: Awaited<ReturnType<k8s.Exec['exec']>> | undefined
      let heartbeat: WebSocketHeartbeat | undefined
      let completed = false
      try {
        await Promise.all([
          finished(writerStream, { readable: false, cleanup: true }),
          new Promise<void>((resolve, reject) => {
            exec
              .exec(
                namespace(),
                podName,
                JOB_CONTAINER_NAME,
                command,
                // the workspace can be far larger than the runner container's memory: pause the
                // socket while tar-fs catches up instead of buffering what it has not written yet
                pausingWriter(writerStream, () => socket),
                errStream,
                null,
                false,
                status => {
                  completed = true
                  heartbeat?.stop()
                  if (status.status !== 'Success' || errStream.size()) {
                    reject(
                      new Error(
                        `Error from cpFromPod: ${status.message || status.status}; ${errStream.getContentsAsString() || ''}`
                      )
                    )
                  } else {
                    resolve()
                  }
                }
              )
              .then(ws => {
                socket = ws
                if (writerStream.destroyed) {
                  socket?.close()
                } else if (!completed) {
                  heartbeat = startCopyHeartbeat(
                    socket,
                    reject,
                    () => completed
                  )
                }
              })
              .catch(reject)
          })
        ])
      } finally {
        completed = true
        heartbeat?.stop()
        writerStream.destroy()
        socket?.close()
      }
      break
    } catch (error) {
      core.debug(`Attempt ${attempt + 1} failed: ${error}`)
      attempt++
      // A partial copy is not retried: the caller falls back to a full one.
      if (attempt >= (fileList ? 1 : 30)) {
        throw new Error(
          `execCpFromPod failed after ${attempt} attempts: ${formatError(error)}`
        )
      }
      // Wait before cleanup to give pending writes a chance to finish.
      await sleep(1000)
      // A failed attempt can leave read-only files (git packs) that the next one cannot overwrite.
      fs.rmSync(targetRunnerPath, { recursive: true, force: true })
    }
  }
}

export async function waitForJobToComplete(jobName: string): Promise<void> {
  const backOffManager = new BackOffManager()
  while (true) {
    try {
      if (await isJobSucceeded(jobName)) {
        return
      }
    } catch (error) {
      throw new Error(`job ${jobName} has failed: ${formatError(error)}`)
    }
    await backOffManager.backOff()
  }
}

export async function createDockerSecret(
  registry: Registry
): Promise<k8s.V1Secret> {
  const authContent = {
    auths: {
      [registry.serverUrl || 'https://index.docker.io/v1/']: {
        username: registry.username,
        password: registry.password,
        auth: Buffer.from(`${registry.username}:${registry.password}`).toString(
          'base64'
        )
      }
    }
  }

  const runnerInstanceLabel = new RunnerInstanceLabel()

  const secretName = getSecretName()
  const secret = new k8s.V1Secret()
  secret.immutable = true
  secret.apiVersion = 'v1'
  secret.metadata = new k8s.V1ObjectMeta()
  secret.metadata.name = secretName
  secret.metadata.namespace = namespace()
  secret.metadata.labels = {
    [runnerInstanceLabel.key]: runnerInstanceLabel.value
  }
  secret.type = 'kubernetes.io/dockerconfigjson'
  secret.kind = 'Secret'
  secret.data = {
    '.dockerconfigjson': Buffer.from(JSON.stringify(authContent)).toString(
      'base64'
    )
  }

  return await k8sApi.createNamespacedSecret({
    namespace: namespace(),
    body: secret
  })
}

export async function createSecretForEnvs(envs: {
  [key: string]: string
}): Promise<string> {
  const runnerInstanceLabel = new RunnerInstanceLabel()

  const secret = new k8s.V1Secret()
  const secretName = getSecretName()
  secret.immutable = true
  secret.apiVersion = 'v1'
  secret.metadata = new k8s.V1ObjectMeta()
  secret.metadata.name = secretName

  secret.metadata.labels = {
    [runnerInstanceLabel.key]: runnerInstanceLabel.value
  }
  secret.kind = 'Secret'
  secret.data = {}
  for (const [key, value] of Object.entries(envs)) {
    secret.data[key] = Buffer.from(value).toString('base64')
  }

  await k8sApi.createNamespacedSecret({
    namespace: namespace(),
    body: secret
  })
  return secretName
}

export async function deleteSecret(name: string): Promise<void> {
  await k8sApi.deleteNamespacedSecret({
    name,
    namespace: namespace()
  })
}

export async function pruneSecrets(): Promise<void> {
  const secretList = await k8sApi.listNamespacedSecret({
    namespace: namespace(),
    labelSelector: new RunnerInstanceLabel().toString()
  })
  if (!secretList.items.length) {
    return
  }

  await Promise.all(
    secretList.items.map(
      async secret =>
        secret.metadata?.name && (await deleteSecret(secret.metadata.name))
    )
  )
}

export async function waitForPodPhases(
  podName: string,
  awaitingPhases: Set<PodPhase>,
  backOffPhases: Set<PodPhase>,
  maxTimeSeconds = DEFAULT_WAIT_FOR_POD_TIME_SECONDS
): Promise<void> {
  const backOffManager = new BackOffManager(maxTimeSeconds)
  let phase: PodPhase = PodPhase.UNKNOWN
  try {
    while (true) {
      phase = await getPodPhase(podName)
      if (awaitingPhases.has(phase)) {
        return
      }

      if (!backOffPhases.has(phase)) {
        throw new Error(
          `Pod ${podName} is unhealthy with phase status ${phase}`
        )
      }
      await backOffManager.backOff()
    }
  } catch (error) {
    throw new Error(
      `Pod ${podName} is unhealthy with phase status ${phase}: ${formatError(error)}`
    )
  }
}

export function getPrepareJobTimeoutSeconds(): number {
  const envTimeoutSeconds =
    process.env['ACTIONS_RUNNER_PREPARE_JOB_TIMEOUT_SECONDS']

  if (!envTimeoutSeconds) {
    return DEFAULT_WAIT_FOR_POD_TIME_SECONDS
  }

  const timeoutSeconds = parseInt(envTimeoutSeconds, 10)
  if (!timeoutSeconds || timeoutSeconds <= 0) {
    core.warning(
      `Prepare job timeout is invalid ("${timeoutSeconds}"): use an int > 0`
    )
    return DEFAULT_WAIT_FOR_POD_TIME_SECONDS
  }

  return timeoutSeconds
}

async function getPodPhase(name: string): Promise<PodPhase> {
  const podPhaseLookup = new Set<string>([
    PodPhase.PENDING,
    PodPhase.RUNNING,
    PodPhase.SUCCEEDED,
    PodPhase.FAILED,
    PodPhase.UNKNOWN
  ])
  const pod = await k8sApi.readNamespacedPod({
    name,
    namespace: namespace()
  })

  if (!pod.status?.phase || !podPhaseLookup.has(pod.status.phase)) {
    return PodPhase.UNKNOWN
  }
  return pod.status?.phase as PodPhase
}

async function isJobSucceeded(name: string): Promise<boolean> {
  const job = await k8sBatchV1Api.readNamespacedJob({
    name,
    namespace: namespace()
  })
  if (job.status?.failed) {
    throw new Error(`job ${name} has failed`)
  }
  return !!job.status?.succeeded
}

export async function getPodLogs(
  podName: string,
  containerName: string
): Promise<void> {
  const log = new k8s.Log(kc)
  const logStream = new stream.PassThrough()
  logStream.on('data', chunk => {
    // use write rather than console.log to prevent double line feed
    process.stdout.write(chunk)
  })

  // The client's pipe does not forward errors from the HTTP response.
  logStream.once('pipe', (source: stream.Readable) => {
    void finished(source, { cleanup: true }).catch((err: Error) => {
      logStream.destroy(err)
    })
  })

  const completion = finished(logStream, { cleanup: true })
  let request: AbortController | undefined
  try {
    await Promise.all([
      completion,
      log
        .log(namespace(), podName, containerName, logStream, {
          follow: true,
          pretty: false,
          timestamps: false
        })
        .then(controller => {
          request = controller
          if (logStream.destroyed) {
            controller.abort()
          }
        })
    ])
  } finally {
    logStream.destroy()
    request?.abort()
  }
}

export async function prunePods(): Promise<void> {
  const podList = await k8sApi.listNamespacedPod({
    namespace: namespace(),
    labelSelector: new RunnerInstanceLabel().toString()
  })
  if (!podList.items.length) {
    return
  }

  await Promise.all(
    podList.items.map(
      async pod => pod.metadata?.name && (await deletePod(pod.metadata.name))
    )
  )
}

export async function getPodStatus(
  name: string
): Promise<k8s.V1PodStatus | undefined> {
  const pod = await k8sApi.readNamespacedPod({
    name,
    namespace: namespace()
  })
  return pod.status
}

export async function isAuthPermissionsOK(): Promise<boolean> {
  const sar = new k8s.V1SelfSubjectAccessReview()
  const asyncs: Promise<k8s.V1SelfSubjectAccessReview>[] = []
  for (const resource of requiredPermissions) {
    for (const verb of resource.verbs) {
      sar.spec = new k8s.V1SelfSubjectAccessReviewSpec()
      sar.spec.resourceAttributes = new k8s.V1ResourceAttributes()
      sar.spec.resourceAttributes.verb = verb
      sar.spec.resourceAttributes.namespace = namespace()
      sar.spec.resourceAttributes.group = resource.group
      sar.spec.resourceAttributes.resource = resource.resource
      sar.spec.resourceAttributes.subresource = resource.subresource
      asyncs.push(
        k8sAuthorizationV1Api.createSelfSubjectAccessReview({ body: sar })
      )
    }
  }
  const responses = await Promise.all(asyncs)
  return responses.every(resp => resp.status?.allowed)
}

export async function isPodContainerAlpine(
  podName: string,
  containerName: string
): Promise<boolean> {
  let isAlpine = true
  try {
    await execPodStep(
      [
        'sh',
        '-c',
        `[ $(cat /etc/*release* | grep -i -e "^ID=*alpine*" -c) != 0 ] || exit 1`
      ],
      podName,
      containerName
    )
  } catch {
    isAlpine = false
  }

  return isAlpine
}

export function namespace(): string {
  if (process.env['ACTIONS_RUNNER_KUBERNETES_NAMESPACE']) {
    return process.env['ACTIONS_RUNNER_KUBERNETES_NAMESPACE']
  }

  const context = kc.getContexts().find(ctx => ctx.namespace)
  if (!context?.namespace) {
    throw new Error(
      'Failed to determine namespace, falling back to `default`. Namespace should be set in context, or in env variable "ACTIONS_RUNNER_KUBERNETES_NAMESPACE"'
    )
  }
  return context.namespace
}

class BackOffManager {
  private backOffSeconds = 1
  totalTime = 0
  constructor(private throwAfterSeconds?: number) {
    if (!throwAfterSeconds || throwAfterSeconds < 0) {
      this.throwAfterSeconds = undefined
    }
  }

  async backOff(): Promise<void> {
    await new Promise(resolve =>
      setTimeout(resolve, this.backOffSeconds * 1000)
    )
    this.totalTime += this.backOffSeconds
    if (this.throwAfterSeconds && this.throwAfterSeconds < this.totalTime) {
      throw new Error('backoff timeout')
    }
    if (this.backOffSeconds < 20) {
      this.backOffSeconds *= 2
    }
    if (this.backOffSeconds > 20) {
      this.backOffSeconds = 20
    }
  }
}

export function containerPorts(
  container: ContainerInfo
): k8s.V1ContainerPort[] {
  const ports: k8s.V1ContainerPort[] = []
  if (!container.portMappings?.length) {
    return ports
  }
  for (const portDefinition of container.portMappings) {
    const portProtoSplit = portDefinition.split('/')
    if (portProtoSplit.length > 2) {
      throw new Error(`Unexpected port format: ${portDefinition}`)
    }

    const port = new k8s.V1ContainerPort()
    port.protocol =
      portProtoSplit.length === 2 ? portProtoSplit[1].toUpperCase() : 'TCP'

    const portSplit = portProtoSplit[0].split(':')
    if (portSplit.length > 2) {
      throw new Error('ports should have at most one ":" separator')
    }

    const parsePort = (p: string): number => {
      const num = Number(p)
      if (!Number.isInteger(num) || num < 1 || num > 65535) {
        throw new Error(`invalid container port: ${p}`)
      }
      return num
    }

    if (portSplit.length === 1) {
      port.containerPort = parsePort(portSplit[0])
    } else {
      port.hostPort = parsePort(portSplit[0])
      port.containerPort = parsePort(portSplit[1])
    }

    ports.push(port)
  }
  return ports
}

export async function getPodByName(name): Promise<k8s.V1Pod> {
  return await k8sApi.readNamespacedPod({
    name,
    namespace: namespace()
  })
}
