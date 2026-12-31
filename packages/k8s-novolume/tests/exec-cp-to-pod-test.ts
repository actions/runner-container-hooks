import { spawnSync } from 'child_process'
import { EventEmitter } from 'events'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { Readable, Writable } from 'stream'
import { execCpToPod } from '../src/k8s'

const MARKER = 'end of copy, listing follows'
const END = 'end of copy listing'

// What the job pod prints: for the copy command, and for the separate
// verification listing that runs when the copy's own listing is not used.
let copyStdout = ''
let verifyStdout = ''
let verifyStatus = 'Success'
let commands: string[] = []

jest.mock('@actions/core', () => ({
  debug: jest.fn(),
  warning: jest.fn()
}))

jest.mock('../src/k8s/utils', () => ({
  ...jest.requireActual('../src/k8s/utils'),
  sleep: jest.fn(async () => undefined)
}))

jest.mock('@kubernetes/client-node', () => ({
  KubeConfig: class {
    loadFromDefault(): void {}
    makeApiClient(): object {
      return {}
    }
    getContexts(): object[] {
      return []
    }
  },
  CoreV1Api: {},
  BatchV1Api: {},
  AuthorizationV1Api: {},
  Exec: class {
    async exec(
      _namespace: string,
      _pod: string,
      _container: string,
      command: string[],
      stdout: Writable,
      _stderr: Writable,
      stdin: Readable | null,
      _tty: boolean,
      status: (s: { status: string }) => void
    ): Promise<EventEmitter> {
      const socket = Object.assign(new EventEmitter(), {
        readyState: 1,
        ping: jest.fn(),
        close: jest.fn(),
        pause: jest.fn(),
        resume: jest.fn()
      })
      const script = command.join(' ')
      commands.push(script)
      const isCopy = script.includes(MARKER)
      const finish = (): void => {
        stdout.write(isCopy ? copyStdout : verifyStdout)
        status({ status: isCopy ? 'Success' : verifyStatus })
      }
      if (stdin) {
        stdin.on('end', () => setImmediate(finish))
        stdin.resume()
      } else {
        setImmediate(finish)
      }
      return socket
    }
  }
}))

// The runner-side listing uses GNU `stat -c`, which macOS lacks.
const hasStatC =
  spawnSync('sh', ['-c', "stat -c '%s' /"], { stdio: 'ignore' }).status === 0
const describeWithStatC = hasStatC ? describe : describe.skip

describeWithStatC('execCpToPod verification', () => {
  let root: string

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'novolume-cp-to-pod-'))
    process.env.ACTIONS_RUNNER_KUBERNETES_NAMESPACE = 'runners'
    commands = []
    verifyStdout = ''
    verifyStatus = 'Success'
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('accepts a copy whose own listing matches without another exec', async () => {
    fs.writeFileSync(path.join(root, 'a'), 'hi')
    copyStdout = `${MARKER}\n2 ./a\n${END}\n`

    await expect(execCpToPod('job-pod', root, '/__w/_temp_pre')).resolves.toBe(
      true
    )
    expect(commands).toHaveLength(1)
  })

  it('does not trust a listing that did not finish', async () => {
    // An empty source copied onto a regular file: every command fails, but
    // the marker still prints and the empty listing would match.
    copyStdout = `${MARKER}\n`
    verifyStatus = 'Failure'

    await expect(execCpToPod('job-pod', root, '/__w/file')).resolves.toBe(false)
    expect(commands.length).toBeGreaterThan(1)
  })

  it('falls back to the separate verification when the listing differs', async () => {
    fs.writeFileSync(path.join(root, 'a'), 'hi')
    copyStdout = `${MARKER}\n3 ./a\n${END}\n`
    verifyStdout = '2 ./a\n'

    await expect(execCpToPod('job-pod', root, '/__w/_temp_pre')).resolves.toBe(
      true
    )
    expect(commands).toHaveLength(2)
  })
})
