import { spawnSync } from 'child_process'
import { EventEmitter } from 'events'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as core from '@actions/core'
import * as k8s from '@kubernetes/client-node'
import { cleanupJob } from '../src/hooks'
import { exitNonZeroIfLoopDrains } from '../src/exit-guard'
import {
  execPodStep,
  isPodContainerAlpine,
  stopJobContainerProcesses
} from '../src/k8s'
import { WebSocketHeartbeat } from '../src/k8s/heartbeat'
import { stopProcessesScript } from '../src/k8s/utils'

// Unit tests that stub the Kubernetes client, so they need no cluster.
// The client loads a kubeconfig with no server behind it, so a call the stubs
// miss fails instead of reaching the developer's current context.
const NO_CLUSTER = 'https://127.0.0.1:1'
jest.mock('@kubernetes/client-node', () => {
  const actual: typeof import('@kubernetes/client-node') = jest.requireActual(
    '@kubernetes/client-node'
  )
  actual.KubeConfig.prototype.loadFromDefault = function (
    this: InstanceType<typeof actual.KubeConfig>
  ) {
    this.loadFromOptions({
      clusters: [{ name: 'none', server: 'https://127.0.0.1:1' }],
      users: [{ name: 'none' }],
      contexts: [{ name: 'none', cluster: 'none', user: 'none' }],
      currentContext: 'none'
    })
  }
  return actual
})

beforeAll(() => {
  process.env.ACTIONS_RUNNER_KUBERNETES_NAMESPACE = 'test-ns'
})

type StatusCallback = (status: k8s.V1Status) => void

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined
  const promise = new Promise<T>(r => {
    resolve = r
  })
  return { promise, resolve }
}

// Lets pending promise callbacks and one I/O turn run before an assertion.
async function flush(): Promise<void> {
  await new Promise(resolve => setImmediate(resolve))
}

function stubExec(
  behave: (ws: EventEmitter, status: StatusCallback, cmd: string[]) => void
): jest.SpyInstance {
  return jest
    .spyOn(k8s.Exec.prototype, 'exec')
    .mockImplementation(async (...args: unknown[]) => {
      const ws = new EventEmitter()
      const command = args[3] as string[]
      const status = args[8] as StatusCallback
      setImmediate(() => behave(ws, status, command))
      return ws
    })
}

function runningJobPod(owner = 'runner-abc'): k8s.V1Pod {
  return {
    metadata: { labels: { 'runner-pod': owner } },
    status: {
      containerStatuses: [
        {
          name: 'job',
          state: { running: {} }
        } as k8s.V1ContainerStatus
      ]
    }
  }
}

it('loads a kubeconfig with no cluster behind it', () => {
  const kc = new k8s.KubeConfig()
  kc.loadFromDefault()
  expect(kc.getCurrentCluster()?.server).toBe(NO_CLUSTER)
})

describe('execPodStep exit status', () => {
  afterEach(() => jest.restoreAllMocks())

  it('resolves with 0 when the status frame reports success', async () => {
    stubExec((ws, status) => {
      status({ status: 'Success' })
      ws.emit('close', 1000, Buffer.from(''))
    })
    await expect(execPodStep(['true'], 'pod', 'job')).resolves.toBe(0)
  })

  it('rejects when the status frame reports a failure', async () => {
    stubExec((ws, status) => {
      status({ status: 'Failure', message: 'command terminated with exit 2' })
      ws.emit('close', 1000, Buffer.from(''))
    })
    await expect(execPodStep(['false'], 'pod', 'job')).rejects.toThrow(
      'command terminated with exit 2'
    )
  })

  it('rejects when the stream closes before any status frame', async () => {
    stubExec(ws => ws.emit('close', 1006, Buffer.from('')))
    await expect(execPodStep(['sleep', '100'], 'pod', 'job')).rejects.toThrow(
      /closed \(code 1006\) before the command reported an exit status/
    )
  })

  it('rejects with the stream error when the stream errors and then closes without a status', async () => {
    stubExec(ws => {
      ws.emit('error', new Error('socket hang up'))
      ws.emit('close', 1006, Buffer.from(''))
    })
    await expect(execPodStep(['sleep', '100'], 'pod', 'job')).rejects.toThrow(
      /closed \(code 1006, last error: socket hang up\) before the command reported an exit status/
    )
  })

  it('rejects and closes the socket when the caller aborts', async () => {
    const close = jest.fn()
    stubExec(ws => Object.assign(ws, { close }))
    const controller = new AbortController()
    const result = execPodStep(
      ['sleep', '100'],
      'pod',
      'job',
      undefined,
      controller.signal
    )
    await flush()
    controller.abort()
    await expect(result).rejects.toThrow('exec aborted by the caller')
    expect(close).toHaveBeenCalled()
  })

  it('ignores an abort after the command reported its status', async () => {
    const close = jest.fn()
    stubExec((ws, status) => {
      Object.assign(ws, { close })
      status({ status: 'Success' })
      ws.emit('close', 1000, Buffer.from(''))
    })
    const controller = new AbortController()
    await expect(
      execPodStep(['true'], 'pod', 'job', undefined, controller.signal)
    ).resolves.toBe(0)
    controller.abort()
    expect(close).not.toHaveBeenCalled()
  })

  it('names the close reason when the stream closes with one', async () => {
    stubExec(ws => ws.emit('close', 1011, Buffer.from('internal error')))
    await expect(execPodStep(['sleep', '100'], 'pod', 'job')).rejects.toThrow(
      /closed \(code 1011, internal error\) before the command reported an exit status/
    )
  })

  it('rejects when the exec connection cannot be opened', async () => {
    jest
      .spyOn(k8s.Exec.prototype, 'exec')
      .mockRejectedValue(new Error('connect ECONNREFUSED'))
    await expect(execPodStep(['true'], 'pod', 'job')).rejects.toThrow(
      'connect ECONNREFUSED'
    )
  })
})

describe('isPodContainerAlpine', () => {
  afterEach(() => jest.restoreAllMocks())

  it('returns true when the check exits 0', async () => {
    stubExec((ws, status) => {
      status({ status: 'Success' })
      ws.emit('close', 1000, Buffer.from(''))
    })
    await expect(isPodContainerAlpine('pod', 'job')).resolves.toBe(true)
  })

  it('returns false when the check exits non-zero', async () => {
    stubExec((ws, status) => {
      status({ status: 'Failure', message: 'command terminated with exit 1' })
      ws.emit('close', 1000, Buffer.from(''))
    })
    await expect(isPodContainerAlpine('pod', 'job')).resolves.toBe(false)
  })

  it('rejects when the stream closes before the check reports a status', async () => {
    stubExec(ws => ws.emit('close', 1006, Buffer.from('')))
    await expect(isPodContainerAlpine('pod', 'job')).rejects.toThrow(
      /before the command reported an exit status/
    )
  })

  it('rejects when the exec connection cannot be opened', async () => {
    jest
      .spyOn(k8s.Exec.prototype, 'exec')
      .mockRejectedValue(new Error('connect ECONNREFUSED'))
    await expect(isPodContainerAlpine('pod', 'job')).rejects.toThrow(
      'connect ECONNREFUSED'
    )
  })
})

describe('exit guard', () => {
  let listenersBefore: Function[]
  beforeEach(() => {
    listenersBefore = process.listeners('beforeExit')
  })
  afterEach(() => {
    // Drop any guard a test registered but did not fire, so it cannot end
    // the jest process.
    for (const l of process.listeners('beforeExit')) {
      if (!listenersBefore.includes(l)) {
        process.removeListener('beforeExit', l as () => void)
      }
    }
    jest.restoreAllMocks()
  })

  it('exits 1 and logs an error when the event loop drains before the hook exits', () => {
    const exit = jest
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never)
    const error = jest.spyOn(core, 'error').mockImplementation(() => undefined)
    exitNonZeroIfLoopDrains()
    process.emit('beforeExit', 0)
    expect(exit).toHaveBeenCalledTimes(1)
    expect(exit).toHaveBeenCalledWith(1)
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('The hook finished without a result')
    )
  })

  it('is installed by the hook entry point', () => {
    jest.isolateModules(() => {
      // A run() that never settles, like an exec whose stream went away.
      jest.doMock('hooklib', () => ({
        ...jest.requireActual('hooklib'),
        getInputFromStdin: async () => new Promise(() => undefined)
      }))
      // require, not import, so these load in the isolated module registry.
      // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
      const isolatedCore = require('@actions/core') as typeof core
      const error = jest
        .spyOn(isolatedCore, 'error')
        .mockImplementation(() => undefined)
      const exit = jest
        .spyOn(process, 'exit')
        .mockImplementation((() => undefined) as never)

      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../src/index')
      expect(exit).not.toHaveBeenCalled()
      process.emit('beforeExit', 0)

      expect(exit).toHaveBeenCalledTimes(1)
      expect(exit).toHaveBeenCalledWith(1)
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining('The hook finished without a result')
      )
    })
  })
})

describe('stopProcessesScript', () => {
  // Runs the real script under sh against a fixture /proc tree. Shell
  // functions stand in for kill and sleep, so nothing on this machine is
  // signalled. TERM ends a process unless it has "ignores-term", KILL ends
  // it unless it has "survives-kill", and neither reaches PID 1 or a process
  // with "unsignalable". A process with "vanishes" cannot be signalled and
  // exits at its second kill -0 check.
  const stubs = [
    'kill() {',
    '  echo "kill $*" >> "$LOG"',
    '  case "$1" in',
    '    -0)',
    '      if [ -e "$ROOT/$2/vanishes" ]; then',
    '        if [ -e "$ROOT/$2/checked" ]; then rm -rf "${ROOT:?}/$2"',
    '        else : > "$ROOT/$2/checked"; fi',
    '        return 1',
    '      fi',
    '      [ -d "$ROOT/$2" ] && [ ! -e "$ROOT/$2/unsignalable" ] ;;',
    '    -TERM|-KILL)',
    '      for d in "$ROOT"/[0-9]*; do',
    '        [ "${d##*/}" = 1 ] && continue',
    '        [ "${d##*/}" = "$$" ] && continue',
    '        [ -e "$d/unsignalable" ] && continue',
    '        [ "$1" = -TERM ] && [ -e "$d/ignores-term" ] && continue',
    '        [ "$1" = -KILL ] && [ -e "$d/survives-kill" ] && continue',
    '        rm -rf "$d"',
    '      done ;;',
    '  esac',
    '}',
    'sleep() { echo "sleep $*" >> "$LOG"; }'
  ].join('\n')

  let root: string
  let log: string
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'stop-procs-'))
    log = path.join(root, 'log')
    fs.writeFileSync(log, '')
  })
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

  function proc(pid: number, comm: string, state: string, ...flags: string[]) {
    const dir = path.join(root, String(pid))
    fs.mkdirSync(dir)
    fs.writeFileSync(
      path.join(dir, 'stat'),
      `${pid} (${comm}) ${state} 1 1 1\n`
    )
    for (const flag of flags) {
      fs.writeFileSync(path.join(dir, flag), '')
    }
  }

  function run(
    graceSeconds: number,
    prelude = ''
  ): { stdout: string; calls: string[] } {
    const result = spawnSync(
      'sh',
      [
        '-c',
        `${stubs}\n${prelude}\n${stopProcessesScript(graceSeconds, root)}`
      ],
      {
        env: { PATH: process.env.PATH, ROOT: root, LOG: log },
        encoding: 'utf8'
      }
    )
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    const calls = fs
      .readFileSync(log, 'utf8')
      .split('\n')
      .filter(l => l && !l.startsWith('kill -0'))
    return { stdout: result.stdout, calls }
  }

  it('parses under sh -n', () => {
    const result = spawnSync('sh', ['-n', '-c', stopProcessesScript(10)])
    expect(result.status).toBe(0)
  })

  it('signals nothing when only PID 1 and zombies are left', () => {
    proc(1, 'tail', 'S')
    proc(42, 'node', 'Z')
    const { stdout, calls } = run(10)
    expect(calls).toEqual([])
    expect(stdout).toBe('')
    expect(fs.existsSync(path.join(root, '1'))).toBe(true)
  })

  it('does not count its own shell as a process left running', () => {
    proc(1, 'tail', 'S')
    const { stdout, calls } = run(
      10,
      'mkdir "$ROOT/$$" && echo "$$ (sh) S 1 1 1" > "$ROOT/$$/stat"'
    )
    expect(calls).toEqual([])
    expect(stdout).toBe('')
  })

  it('skips a process whose stat line is empty', () => {
    proc(1, 'tail', 'S')
    fs.mkdirSync(path.join(root, '42'))
    fs.writeFileSync(path.join(root, '42', 'stat'), '\n')
    const { stdout, calls } = run(10)
    expect(calls).toEqual([])
    expect(stdout).toBe('')
  })

  it('does not print a process that exits between the scan and the signal check', () => {
    proc(1, 'tail', 'S')
    proc(42, 'node', 'S', 'vanishes')
    const { stdout, calls } = run(10)
    expect(calls).toEqual([])
    expect(stdout).toBe('')
  })

  it('sends SIGTERM and stops once the processes exit', () => {
    proc(1, 'tail', 'S')
    proc(42, 'node', 'R')
    proc(43, 'sh', 'S')
    const { stdout, calls } = run(10)
    expect(calls).toEqual(['kill -TERM -1'])
    expect(stdout).toBe('Stopping processes left in the job container\n')
    expect(fs.existsSync(path.join(root, '42'))).toBe(false)
  })

  it('counts a process whose comm contains ") Z " as alive', () => {
    proc(1, 'tail', 'S')
    proc(42, 'a) Z b', 'S')
    const { calls } = run(10)
    expect(calls).toEqual(['kill -TERM -1'])
  })

  it('waits the grace period, then sends SIGKILL to a process that ignores SIGTERM', () => {
    proc(1, 'tail', 'S')
    proc(42, 'psql', 'S', 'ignores-term')
    const { stdout, calls } = run(3)
    expect(calls).toEqual([
      'kill -TERM -1',
      'sleep 1',
      'sleep 1',
      'sleep 1',
      'kill -KILL -1'
    ])
    expect(stdout).toBe(
      'Stopping processes left in the job container\n' +
        'Processes still running after 3s, sending SIGKILL\n'
    )
  })

  it.each([
    { grace: 2.7, sleeps: 2 },
    { grace: -5, sleeps: 0 }
  ])(
    'rounds a grace period of $grace down to $sleeps whole seconds',
    ({ grace, sleeps }) => {
      proc(1, 'tail', 'S')
      proc(42, 'psql', 'S', 'ignores-term')
      const { stdout, calls } = run(grace)
      expect(calls).toEqual([
        'kill -TERM -1',
        ...Array(sleeps).fill('sleep 1'),
        'kill -KILL -1'
      ])
      expect(stdout).toBe(
        'Stopping processes left in the job container\n' +
          `Processes still running after ${sleeps}s, sending SIGKILL\n`
      )
    }
  )

  it('sends no signal and prints the PIDs when the processes left cannot be signalled', () => {
    proc(1, 'tail', 'S')
    proc(50, 'sudo', 'S', 'unsignalable')
    const { stdout, calls } = run(10)
    expect(calls).toEqual([])
    expect(stdout).toBe('Processes still running in the job container: 50\n')
  })

  it('does not wait on a process it cannot signal, and prints it', () => {
    proc(1, 'tail', 'S')
    proc(42, 'node', 'R')
    proc(50, 'sudo', 'S', 'unsignalable')
    const { stdout, calls } = run(10)
    expect(calls).toEqual(['kill -TERM -1'])
    expect(stdout).toBe(
      'Stopping processes left in the job container\n' +
        'Processes still running in the job container: 50\n'
    )
  })

  it('waits up to 5s after SIGKILL, then prints a process that survives it', () => {
    proc(1, 'tail', 'S')
    proc(42, 'node', 'D', 'ignores-term', 'survives-kill')
    const { stdout, calls } = run(0)
    expect(calls).toEqual([
      'kill -TERM -1',
      'kill -KILL -1',
      ...Array(5).fill('sleep 1')
    ])
    expect(stdout).toBe(
      'Stopping processes left in the job container\n' +
        'Processes still running after 0s, sending SIGKILL\n' +
        'Processes still running in the job container: 42\n'
    )
  })
})

describe('cleanup stops job processes before deleting pods', () => {
  beforeEach(() => {
    process.env.ACTIONS_RUNNER_POD_NAME = 'runner-abc'
  })
  afterEach(() => jest.restoreAllMocks())

  function stubPrune(calls: string[]): void {
    jest
      .spyOn(k8s.BatchV1Api.prototype, 'listNamespacedJob')
      .mockResolvedValue({ items: [] })
    jest
      .spyOn(k8s.CoreV1Api.prototype, 'listNamespacedPod')
      .mockImplementation(async () => {
        calls.push('listPods')
        return { items: [{ metadata: { name: 'runner-abc-workflow' } }] }
      })
    jest
      .spyOn(k8s.CoreV1Api.prototype, 'deleteNamespacedPod')
      .mockImplementation(async () => {
        calls.push('deletePod')
        // Report the pod as gone, so cleanup stops waiting for its deletion.
        jest
          .spyOn(k8s.CoreV1Api.prototype, 'readNamespacedPod')
          .mockRejectedValue(new k8s.ApiException(404, 'Not Found', {}, {}))
        return {}
      })
    jest
      .spyOn(k8s.CoreV1Api.prototype, 'listNamespacedSecret')
      .mockResolvedValue({ items: [] })
  }

  it('runs the stop script in the job container before deleting the pod', async () => {
    const calls: string[] = []
    jest
      .spyOn(k8s.CoreV1Api.prototype, 'readNamespacedPod')
      .mockResolvedValue(runningJobPod())
    const exec = stubExec((ws, status, cmd) => {
      calls.push(`exec:${cmd[0]}`)
      status({ status: 'Success' })
      ws.emit('close', 1000, Buffer.from(''))
    })
    stubPrune(calls)
    jest
      .spyOn(k8s.BatchV1Api.prototype, 'listNamespacedJob')
      .mockImplementation(async () => {
        calls.push('listJobs')
        return { items: [] }
      })

    await cleanupJob()

    expect(exec).toHaveBeenCalledTimes(1)
    const [, pod, container, command] = exec.mock.calls[0]
    expect(pod).toBe('runner-abc-workflow')
    expect(container).toBe('job')
    expect(command).toEqual(['sh', '-c', stopProcessesScript(10)])
    expect(calls).toEqual(['exec:sh', 'listJobs', 'listPods', 'deletePod'])
  })

  it('still deletes the pod when stopping the processes fails', async () => {
    const calls: string[] = []
    jest
      .spyOn(k8s.CoreV1Api.prototype, 'readNamespacedPod')
      .mockResolvedValue(runningJobPod())
    stubExec(ws => {
      calls.push('exec')
      ws.emit('close', 1006, Buffer.from(''))
    })
    stubPrune(calls)
    const warning = jest
      .spyOn(core, 'warning')
      .mockImplementation(() => undefined)

    await expect(cleanupJob()).resolves.toBeUndefined()
    expect(calls).toEqual(['exec', 'listPods', 'deletePod'])
    expect(warning).toHaveBeenCalledWith(
      expect.stringContaining(
        'Failed to stop processes in the job container before cleanup'
      )
    )
  })

  it('skips the exec without a warning when the job pod is already gone', async () => {
    const calls: string[] = []
    jest
      .spyOn(k8s.CoreV1Api.prototype, 'readNamespacedPod')
      .mockRejectedValue(new k8s.ApiException(404, 'Not Found', {}, {}))
    const exec = jest.spyOn(k8s.Exec.prototype, 'exec')
    stubPrune(calls)
    const warning = jest
      .spyOn(core, 'warning')
      .mockImplementation(() => undefined)

    await cleanupJob()

    expect(exec).not.toHaveBeenCalled()
    expect(warning).not.toHaveBeenCalled()
    expect(calls).toEqual(['listPods', 'deletePod'])
  })

  it('warns and still deletes the pod when reading the pod fails', async () => {
    const calls: string[] = []
    jest
      .spyOn(k8s.CoreV1Api.prototype, 'readNamespacedPod')
      .mockRejectedValue(new k8s.ApiException(500, 'Internal Error', {}, {}))
    const exec = jest.spyOn(k8s.Exec.prototype, 'exec')
    stubPrune(calls)
    const warning = jest
      .spyOn(core, 'warning')
      .mockImplementation(() => undefined)

    await cleanupJob()

    expect(exec).not.toHaveBeenCalled()
    expect(warning).toHaveBeenCalledWith(
      expect.stringMatching(
        /Failed to stop processes in the job container before cleanup: .*HTTP-Code: 500/
      )
    )
    expect(calls).toEqual(['listPods', 'deletePod'])
  })

  it('still deletes the pod when the stop fails with a value that is not an Error', async () => {
    const calls: string[] = []
    jest
      .spyOn(k8s.CoreV1Api.prototype, 'readNamespacedPod')
      .mockRejectedValue(Symbol('boom'))
    stubPrune(calls)
    const warning = jest
      .spyOn(core, 'warning')
      .mockImplementation(() => undefined)

    await expect(cleanupJob()).resolves.toBeUndefined()
    expect(warning).toHaveBeenCalledWith(
      'Failed to stop processes in the job container before cleanup: Symbol(boom)'
    )
    expect(calls).toEqual(['listPods', 'deletePod'])
  })

  it('skips the exec when the job container is not running', async () => {
    const calls: string[] = []
    jest.spyOn(k8s.CoreV1Api.prototype, 'readNamespacedPod').mockResolvedValue({
      metadata: { labels: { 'runner-pod': 'runner-abc' } },
      status: { containerStatuses: [] }
    })
    const exec = jest.spyOn(k8s.Exec.prototype, 'exec')
    stubPrune(calls)

    await cleanupJob()

    expect(exec).not.toHaveBeenCalled()
    expect(calls).toEqual(['listPods', 'deletePod'])
  })

  it.each([
    ['carries another runner label', runningJobPod('runner-abc-other')],
    ['carries no runner label', { ...runningJobPod(), metadata: {} }],
    [
      'belongs to another runner and sets hostPID',
      {
        ...runningJobPod('runner-abc-other'),
        spec: { containers: [], hostPID: true }
      }
    ]
  ])('skips the exec without a warning when the pod %s', async (_, pod) => {
    const calls: string[] = []
    jest
      .spyOn(k8s.CoreV1Api.prototype, 'readNamespacedPod')
      .mockResolvedValue(pod)
    const exec = jest.spyOn(k8s.Exec.prototype, 'exec')
    stubPrune(calls)
    const warning = jest
      .spyOn(core, 'warning')
      .mockImplementation(() => undefined)

    await cleanupJob()

    expect(exec).not.toHaveBeenCalled()
    expect(warning).not.toHaveBeenCalled()
    expect(calls).toEqual(['listPods', 'deletePod'])
  })

  it.each([{ shareProcessNamespace: true }, { hostPID: true }])(
    'warns and skips the exec when the pod spec sets %o',
    async setting => {
      const calls: string[] = []
      jest
        .spyOn(k8s.CoreV1Api.prototype, 'readNamespacedPod')
        .mockResolvedValue({
          ...runningJobPod(),
          spec: { containers: [], ...setting }
        })
      const exec = jest.spyOn(k8s.Exec.prototype, 'exec')
      stubPrune(calls)
      const warning = jest
        .spyOn(core, 'warning')
        .mockImplementation(() => undefined)

      await cleanupJob()

      expect(exec).not.toHaveBeenCalled()
      expect(warning).toHaveBeenCalledWith(
        expect.stringContaining('shareProcessNamespace or hostPID')
      )
      expect(calls).toEqual(['listPods', 'deletePod'])
    }
  )

  it('skips the exec without a warning when a shared-PID pod has no running job container', async () => {
    const calls: string[] = []
    jest.spyOn(k8s.CoreV1Api.prototype, 'readNamespacedPod').mockResolvedValue({
      metadata: { labels: { 'runner-pod': 'runner-abc' } },
      spec: { containers: [], shareProcessNamespace: true },
      status: { containerStatuses: [] }
    })
    const exec = jest.spyOn(k8s.Exec.prototype, 'exec')
    stubPrune(calls)
    const warning = jest
      .spyOn(core, 'warning')
      .mockImplementation(() => undefined)

    await cleanupJob()

    expect(exec).not.toHaveBeenCalled()
    expect(warning).not.toHaveBeenCalled()
    expect(calls).toEqual(['listPods', 'deletePod'])
  })

  it('gives up on a pod read that never returns, after the timeout', async () => {
    jest
      .spyOn(k8s.CoreV1Api.prototype, 'readNamespacedPod')
      .mockReturnValue(new Promise(() => undefined))
    const exec = jest.spyOn(k8s.Exec.prototype, 'exec')

    await expect(
      stopJobContainerProcesses('runner-abc-workflow', 0, 50)
    ).rejects.toThrow('timed out after 50ms stopping job processes')
    expect(exec).not.toHaveBeenCalled()
  })

  it('gives up on an exec that never reports, after the timeout', async () => {
    jest
      .spyOn(k8s.CoreV1Api.prototype, 'readNamespacedPod')
      .mockResolvedValue(runningJobPod())
    const close = jest.fn()
    stubExec(ws => Object.assign(ws, { close }))
    const stop = jest.spyOn(WebSocketHeartbeat.prototype, 'stop')

    await expect(
      stopJobContainerProcesses('runner-abc-workflow', 0, 50)
    ).rejects.toThrow('timed out after 50ms stopping job processes')
    expect(close).toHaveBeenCalled()
    expect(stop).toHaveBeenCalled()
  })

  it('closes the exec socket that arrives after the timeout', async () => {
    jest
      .spyOn(k8s.CoreV1Api.prototype, 'readNamespacedPod')
      .mockResolvedValue(runningJobPod())
    const close = jest.fn()
    const socket = deferred<EventEmitter>()
    jest
      .spyOn(k8s.Exec.prototype, 'exec')
      .mockImplementation(async () => (await socket.promise) as never)
    const stop = jest.spyOn(WebSocketHeartbeat.prototype, 'stop')

    await expect(
      stopJobContainerProcesses('runner-abc-workflow', 0, 50)
    ).rejects.toThrow('timed out after 50ms stopping job processes')
    expect(close).not.toHaveBeenCalled()
    socket.resolve(Object.assign(new EventEmitter(), { close }))
    await flush()
    expect(close).toHaveBeenCalled()
    expect(stop).toHaveBeenCalled()
  })

  it('does not open an exec when the pod read returns after the timeout', async () => {
    const pod = deferred<k8s.V1Pod>()
    const read = jest
      .spyOn(k8s.CoreV1Api.prototype, 'readNamespacedPod')
      .mockImplementation(async () => pod.promise)
    const exec = jest.spyOn(k8s.Exec.prototype, 'exec')

    await expect(
      stopJobContainerProcesses('runner-abc-workflow', 0, 50)
    ).rejects.toThrow('timed out after 50ms stopping job processes')
    pod.resolve(runningJobPod())
    await flush()
    expect(read).toHaveBeenCalled()
    expect(exec).not.toHaveBeenCalled()
  })
})
