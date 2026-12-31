const mockExec = jest.fn()
const mockReadNamespacedPod = jest.fn()
const mockReadNamespacedJob = jest.fn()

jest.mock('@actions/core', () => ({
  debug: jest.fn(),
  warning: jest.fn(),
  error: jest.fn()
}))

jest.mock('@kubernetes/client-node', () => {
  return {
    KubeConfig: jest.fn().mockImplementation(() => ({
      loadFromDefault: jest.fn(),
      makeApiClient: jest.fn().mockImplementation(ApiClass => {
        const name = ApiClass?.name || ApiClass?.toString() || ''
        if (name.includes('Batch')) {
          return { readNamespacedJob: mockReadNamespacedJob }
        }
        if (name.includes('Authorization')) {
          return { createSelfSubjectAccessReview: jest.fn() }
        }
        return { readNamespacedPod: mockReadNamespacedPod }
      }),
      getContexts: jest.fn().mockReturnValue([{ namespace: 'test-namespace' }])
    })),
    Exec: jest.fn().mockImplementation(() => ({ exec: mockExec })),
    // eslint-disable-next-line @typescript-eslint/no-extraneous-class
    CoreV1Api: class CoreV1Api {},
    // eslint-disable-next-line @typescript-eslint/no-extraneous-class
    BatchV1Api: class BatchV1Api {},
    // eslint-disable-next-line @typescript-eslint/no-extraneous-class
    AuthorizationV1Api: class AuthorizationV1Api {},
    Log: jest.fn()
  }
})

jest.mock('tar-fs', () => ({
  default: {
    pack: jest.fn().mockReturnValue({ pipe: jest.fn(), destroy: jest.fn() }),
    extract: jest.fn()
  },
  __esModule: true
}))

jest.mock('../src/k8s/utils', () => {
  const actual = jest.requireActual('../src/k8s/utils')
  return {
    ...actual,
    sleep: jest.fn().mockResolvedValue(undefined)
  }
})

import {
  execCalculateOutputHashSorted,
  execCpToPod,
  execCpFromPod,
  execPodStep,
  waitForJobToComplete,
  waitForPodPhases
} from '../src/k8s'
import { PodPhase } from '../src/k8s/utils'
import * as core from '@actions/core'
import { EventEmitter } from 'events'
import { Writable } from 'stream'
import tar from 'tar-fs'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

class MockCopyWebSocket extends EventEmitter {
  readyState = 1
  ping = jest.fn()
  close = jest.fn(() => {
    this.readyState = 3
    process.nextTick(() => this.emit('close'))
  })
}

describe('error serialization', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(tar.extract).mockImplementation(
      () =>
        new Writable({
          write(_chunk, _encoding, callback) {
            callback()
          }
        })
    )
    process.env['ACTIONS_RUNNER_KUBERNETES_NAMESPACE'] = 'test-namespace'
  })

  afterEach(() => {
    delete process.env['ACTIONS_RUNNER_KUBERNETES_NAMESPACE']
  })

  describe('execCpToPod', () => {
    it('should include Error.message in thrown error after retries', async () => {
      mockExec.mockRejectedValue(new Error('connection refused'))

      await expect(
        execCpToPod('test-pod', '/tmp/src', '/workspace')
      ).rejects.toThrow('cpToPod failed after 30 attempts: connection refused')
    })

    it('should use String() for non-Error throwables', async () => {
      mockExec.mockRejectedValue('raw string error')

      await expect(
        execCpToPod('test-pod', '/tmp/src', '/workspace')
      ).rejects.toThrow('cpToPod failed after 30 attempts: raw string error')
    })

    it('should not produce empty braces in error message', async () => {
      mockExec.mockRejectedValue(new Error('ETIMEOUT'))

      await expect(
        execCpToPod('test-pod', '/tmp/src', '/workspace')
      ).rejects.toMatchObject({
        message: expect.not.stringContaining('{}')
      })
    })
  })

  describe('execCpFromPod', () => {
    function serveArchive(source: string): void {
      const actualTar = jest.requireActual<typeof tar>('tar-fs')
      jest.mocked(tar.extract).mockImplementation(actualTar.extract)
      mockExec.mockImplementation(
        async (
          _namespace,
          _pod,
          _container,
          _command,
          stdout,
          _stderr,
          _stdin,
          _tty,
          status
        ) => {
          actualTar
            .pack(source)
            .on('error', error => stdout.destroy(error))
            .on('end', () => status({ status: 'Success' }))
            .pipe(stdout)
          return new MockCopyWebSocket()
        }
      )
    }

    it.each([
      ['/workspace/output', 'output'],
      ['/__w', '__w/output']
    ])(
      'extracts files and internal links from %s before returning',
      async (containerPath, workspacePath) => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'novolume-archive-'))
        const source = path.join(root, 'source')
        const destination = path.join(root, 'destination')
        const actionPath = path.join(workspacePath, 'composite')
        try {
          fs.mkdirSync(path.join(source, actionPath), { recursive: true })
          fs.mkdirSync(destination)
          const content = 'runs:\n  using: composite\n'
          fs.writeFileSync(
            path.join(source, actionPath, 'action.yaml'),
            content
          )
          fs.writeFileSync(
            path.join(source, actionPath, 'goodbye.sh'),
            '#!/bin/sh\necho goodbye\n',
            { mode: 0o755 }
          )
          fs.symlinkSync(
            'action.yaml',
            path.join(source, actionPath, 'manifest-link')
          )
          fs.symlinkSync(
            '../composite/action.yaml',
            path.join(source, actionPath, 'relative-link')
          )
          fs.symlinkSync(
            '/usr/bin/python3',
            path.join(source, actionPath, 'interpreter')
          )
          fs.symlinkSync(
            '../../neighbor',
            path.join(source, actionPath, 'outside-workspace')
          )
          fs.symlinkSync(
            '../composite/../composite/action.yaml',
            path.join(source, actionPath, 'inner-parent-link')
          )
          serveArchive(source)

          await execCpFromPod(
            'test-pod',
            containerPath,
            destination,
            workspacePath
          )

          expect(
            fs.readFileSync(
              path.join(destination, actionPath, 'action.yaml'),
              'utf8'
            )
          ).toBe(content)
          expect(
            fs.statSync(path.join(destination, actionPath, 'goodbye.sh')).mode &
              0o777
          ).toBe(0o755)
          expect(
            fs.readlinkSync(path.join(destination, actionPath, 'manifest-link'))
          ).toBe('action.yaml')
          expect(
            fs.readFileSync(
              path.join(destination, actionPath, 'relative-link'),
              'utf8'
            )
          ).toBe(content)
          for (const name of [
            'interpreter',
            'outside-workspace',
            'inner-parent-link'
          ]) {
            expect(
              fs.lstatSync(path.join(destination, actionPath, name), {
                throwIfNoEntry: false
              })
            ).toBeUndefined()
          }
        } finally {
          fs.rmSync(root, { recursive: true, force: true })
        }
      }
    )

    it.each([
      ['/__w/_temp/_runner_file_commands', '_runner_file_commands', undefined],
      ['/__w', '__w/_temp', '__w/output']
    ])(
      'still validates links in control files from %s',
      async (containerPath, controlPath, workspacePath) => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'novolume-archive-'))
        const source = path.join(root, 'source')
        const destination = path.join(root, 'destination')
        try {
          fs.mkdirSync(path.join(source, controlPath), { recursive: true })
          fs.mkdirSync(destination)
          fs.symlinkSync(
            '/usr/bin/python3',
            path.join(source, controlPath, 'link')
          )
          serveArchive(source)

          await expect(
            execCpFromPod('test-pod', containerPath, destination, workspacePath)
          ).rejects.toThrow('is not a valid symlink')
        } finally {
          fs.rmSync(root, { recursive: true, force: true })
        }
      }
    )

    it('waits for extraction to finish after the remote tar succeeds', async () => {
      let finishExtraction: () => void = () => {
        throw new Error('extraction has not started')
      }
      const extractionStarted = new Promise<void>(resolve => {
        jest.mocked(tar.extract).mockImplementation(
          () =>
            new Writable({
              final(callback) {
                finishExtraction = callback
                resolve()
              }
            })
        )
      })
      const close = jest.fn()
      mockExec.mockImplementation(
        async (
          _namespace,
          _pod,
          _container,
          _command,
          stdout,
          _stderr,
          _stdin,
          _tty,
          status
        ) => {
          stdout.end()
          status({ status: 'Success' })
          return Promise.resolve({ close })
        }
      )
      let completed = false
      const copying = execCpFromPod(
        'test-pod',
        '/workspace/output',
        '/tmp/dst'
      ).then(() => {
        completed = true
      })
      await extractionStarted
      await new Promise(resolve => setImmediate(resolve))
      expect(completed).toBe(false)

      finishExtraction()
      await copying
      expect(completed).toBe(true)
      expect(close).toHaveBeenCalled()
    })

    it('rejects a failed remote tar even when stderr is empty', async () => {
      mockExec.mockImplementation(
        async (
          _namespace,
          _pod,
          _container,
          _command,
          stdout,
          _stderr,
          _stdin,
          _tty,
          status
        ) => {
          stdout.end()
          status({ status: 'Failure', message: 'tar exited 2' })
          return Promise.resolve({ close: jest.fn() })
        }
      )

      await expect(
        execCpFromPod('test-pod', '/workspace/output', '/tmp/dst')
      ).rejects.toThrow('tar exited 2')
    })

    it('rejects extraction errors even when the remote tar succeeds', async () => {
      jest.mocked(tar.extract).mockImplementation(
        () =>
          new Writable({
            final(callback) {
              callback(new Error('incomplete archive'))
            }
          })
      )
      mockExec.mockImplementation(
        async (
          _namespace,
          _pod,
          _container,
          _command,
          stdout,
          _stderr,
          _stdin,
          _tty,
          status
        ) => {
          stdout.end()
          status({ status: 'Success' })
          return Promise.resolve({ close: jest.fn() })
        }
      )

      await expect(
        execCpFromPod('test-pod', '/workspace/output', '/tmp/dst')
      ).rejects.toThrow('incomplete archive')
    })

    it('should include Error.message in thrown error after retries', async () => {
      mockExec.mockRejectedValue(new Error('container not found'))

      await expect(
        execCpFromPod('test-pod', '/workspace/output', '/tmp/dst')
      ).rejects.toThrow(
        'execCpFromPod failed after 30 attempts: container not found'
      )
    })

    it('should use String() for non-Error throwables', async () => {
      mockExec.mockRejectedValue(42)

      await expect(
        execCpFromPod('test-pod', '/workspace/output', '/tmp/dst')
      ).rejects.toThrow('execCpFromPod failed after 30 attempts: 42')
    })
  })

  describe('copy heartbeats', () => {
    const originalPeriod = process.env.ACTIONS_RUNNER_HEARTBEAT_PERIOD_MS
    const originalDeadline = process.env.ACTIONS_RUNNER_HEARTBEAT_DEADLINE_MS

    beforeEach(() => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
      process.env.ACTIONS_RUNNER_HEARTBEAT_PERIOD_MS = '10'
      process.env.ACTIONS_RUNNER_HEARTBEAT_DEADLINE_MS = '20'
    })

    afterEach(() => {
      jest.useRealTimers()
      if (originalPeriod === undefined) {
        delete process.env.ACTIONS_RUNNER_HEARTBEAT_PERIOD_MS
      } else {
        process.env.ACTIONS_RUNNER_HEARTBEAT_PERIOD_MS = originalPeriod
      }
      if (originalDeadline === undefined) {
        delete process.env.ACTIONS_RUNNER_HEARTBEAT_DEADLINE_MS
      } else {
        process.env.ACTIONS_RUNNER_HEARTBEAT_DEADLINE_MS = originalDeadline
      }
    })

    it.each([
      ['to', async () => execCpToPod('test-pod', '/tmp/src', '/workspace')],
      [
        'from',
        async () => execCpFromPod('test-pod', '/workspace/output', '/tmp/dst')
      ]
    ])('retries a stalled copy %s the pod', async (_direction, copy) => {
      const socket = new MockCopyWebSocket()
      mockExec
        .mockResolvedValueOnce(socket)
        .mockRejectedValue(new Error('retry refused'))

      const result = copy().catch(error => error)
      await jest.advanceTimersByTimeAsync(31)

      expect(socket.ping).toHaveBeenCalled()
      expect(socket.close).toHaveBeenCalled()
      expect(core.warning).toHaveBeenCalledWith(
        expect.stringContaining('No pong received')
      )
      expect(mockExec).toHaveBeenCalledTimes(30)
      expect((await result).message).toContain('retry refused')
      expect(jest.getTimerCount()).toBe(0)
    })

    it('stops the upload heartbeat after a successful transfer', async () => {
      const socket = new MockCopyWebSocket()
      const source = fs.mkdtempSync(path.join(os.tmpdir(), 'novolume-upload-'))
      let finishTransfer = (): void => {
        throw new Error('transfer has not started')
      }
      mockExec
        .mockImplementationOnce(
          async (
            _namespace,
            _pod,
            _container,
            _command,
            _stdout,
            _stderr,
            _stdin,
            _tty,
            status
          ) => {
            finishTransfer = () => status({ status: 'Success' })
            return socket
          }
        )
        .mockImplementationOnce(
          async (
            _namespace,
            _pod,
            _container,
            _command,
            _stdout,
            _stderr,
            _stdin,
            _tty,
            status
          ) => {
            status({ status: 'Success' })
            return new MockCopyWebSocket()
          }
        )

      try {
        const copying = execCpToPod('test-pod', source, '/workspace')
        await jest.advanceTimersByTimeAsync(10)
        expect(socket.ping).toHaveBeenCalled()
        socket.emit('pong')
        await jest.advanceTimersByTimeAsync(15)
        expect(socket.close).not.toHaveBeenCalled()

        finishTransfer()
        await copying
        const pingCount = socket.ping.mock.calls.length
        await jest.advanceTimersByTimeAsync(100)
        expect(socket.ping).toHaveBeenCalledTimes(pingCount)
        expect(jest.getTimerCount()).toBe(0)
      } finally {
        fs.rmSync(source, { recursive: true, force: true })
      }
    })

    it('stops the download heartbeat after a successful transfer', async () => {
      const socket = new MockCopyWebSocket()
      let finishTransfer = (): void => {
        throw new Error('transfer has not started')
      }
      let finishExtraction: (error?: Error | null) => void = () => {
        throw new Error('extraction has not started')
      }
      const extractionStarted = new Promise<void>(resolve => {
        jest.mocked(tar.extract).mockImplementation(
          () =>
            new Writable({
              final(callback) {
                finishExtraction = callback
                resolve()
              }
            })
        )
      })
      mockExec.mockImplementationOnce(
        async (
          _namespace,
          _pod,
          _container,
          _command,
          stdout,
          _stderr,
          _stdin,
          _tty,
          status
        ) => {
          finishTransfer = () => {
            stdout.end()
            status({ status: 'Success' })
          }
          return socket
        }
      )

      const copying = execCpFromPod('test-pod', '/workspace/output', '/tmp/dst')
      await jest.advanceTimersByTimeAsync(10)
      expect(socket.ping).toHaveBeenCalled()

      finishTransfer()
      await extractionStarted
      socket.emit('pong')
      await jest.advanceTimersByTimeAsync(30)
      expect(socket.close).not.toHaveBeenCalled()
      expect(mockExec).toHaveBeenCalledTimes(1)

      finishExtraction()
      await copying
      await jest.advanceTimersByTimeAsync(100)
      expect(socket.close).toHaveBeenCalled()
      expect(jest.getTimerCount()).toBe(0)
    })

    it('times out a stalled remote copy-verification command', async () => {
      const socket = new MockCopyWebSocket()
      mockExec.mockResolvedValue(socket)

      const verification = execCalculateOutputHashSorted('test-pod', 'job', [
        'sh',
        '-c',
        'true'
      ]).catch(error => error)
      await jest.advanceTimersByTimeAsync(31)

      expect(socket.ping).toHaveBeenCalled()
      expect(socket.close).toHaveBeenCalled()
      expect((await verification).message).toContain(
        'WebSocket heartbeat timeout'
      )
      expect(jest.getTimerCount()).toBe(0)
    })
  })

  describe('waitForJobToComplete', () => {
    it('should include Error.message when job fails', async () => {
      mockReadNamespacedJob.mockResolvedValue({
        status: { failed: 1 }
      })

      await expect(waitForJobToComplete('my-job')).rejects.toThrow(
        'job my-job has failed: job my-job has failed'
      )
    })

    it('should include Error.message when API call throws', async () => {
      mockReadNamespacedJob.mockRejectedValue(new Error('403 Forbidden'))

      await expect(waitForJobToComplete('my-job')).rejects.toThrow(
        'job my-job has failed: 403 Forbidden'
      )
    })

    it('should use String() for non-Error throwables from API', async () => {
      mockReadNamespacedJob.mockRejectedValue('unexpected API failure')

      await expect(waitForJobToComplete('my-job')).rejects.toThrow(
        'job my-job has failed: unexpected API failure'
      )
    })
  })

  describe('waitForPodPhases', () => {
    it('should include error message when pod enters unhealthy phase', async () => {
      mockReadNamespacedPod.mockResolvedValue({
        status: { phase: 'Failed' }
      })

      await expect(
        waitForPodPhases(
          'test-pod',
          new Set([PodPhase.RUNNING]),
          new Set([PodPhase.PENDING])
        )
      ).rejects.toThrow(/Pod test-pod is unhealthy with phase status Failed/)
    })

    it('should include Error.message when API call throws', async () => {
      mockReadNamespacedPod.mockRejectedValue(new Error('network timeout'))

      await expect(
        waitForPodPhases(
          'test-pod',
          new Set([PodPhase.RUNNING]),
          new Set([PodPhase.PENDING])
        )
      ).rejects.toThrow(
        'Pod test-pod is unhealthy with phase status Unknown: network timeout'
      )
    })

    it('should not produce empty braces from Error objects', async () => {
      mockReadNamespacedPod.mockRejectedValue(new Error('socket hang up'))

      try {
        await waitForPodPhases(
          'test-pod',
          new Set([PodPhase.RUNNING]),
          new Set([PodPhase.PENDING])
        )
        fail('Expected waitForPodPhases to throw')
      } catch (error) {
        const msg = (error as Error).message
        expect(msg).not.toContain('{}')
        expect(msg).toContain('socket hang up')
      }
    })
  })
})

describe('execPodStep without an exec status', () => {
  it('rejects when the WebSocket closes before the status arrives', async () => {
    const socket = new MockCopyWebSocket()
    mockExec.mockImplementation(async () => {
      process.nextTick(() => {
        socket.readyState = 3
        socket.emit('close')
      })
      return socket
    })

    await expect(
      execPodStep(['sh', '-c', 'true'], 'test-pod', 'job')
    ).rejects.toThrow('WebSocket closed before the exec status arrived')
  })

  it('rejects when the WebSocket is already closed without a status', async () => {
    const socket = new MockCopyWebSocket()
    socket.readyState = 3
    mockExec.mockResolvedValue(socket)

    await expect(
      execPodStep(['sh', '-c', 'true'], 'test-pod', 'job')
    ).rejects.toThrow('WebSocket closed before the exec status arrived')
  })

  it('resolves when the status arrives before the WebSocket closes', async () => {
    const socket = new MockCopyWebSocket()
    mockExec.mockImplementation(
      async (
        _ns,
        _pod,
        _container,
        _command,
        _out,
        _err,
        _in,
        _tty,
        status
      ) => {
        process.nextTick(() => status({ status: 'Success' }))
        return socket
      }
    )

    await expect(
      execPodStep(['sh', '-c', 'true'], 'test-pod', 'job')
    ).resolves.toBe(0)
    expect(socket.close).toHaveBeenCalled()
  })
})
