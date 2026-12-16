import { EventEmitter } from 'events'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { Writable } from 'stream'
import tarStream from 'tar-stream'
import * as core from '@actions/core'
import { execCpFromPod } from '../src/k8s'
import { sleep } from '../src/k8s/utils'

type Entry = {
  name: string
  type: 'directory' | 'file'
  mode: number
  body?: Buffer
}

let archive: Buffer
let calls = 0
let dropFirstCopy = false

jest.mock('@actions/core', () => ({
  debug: jest.fn(),
  warning: jest.fn()
}))

jest.mock('../src/k8s/utils', () => ({
  ...jest.requireActual('../src/k8s/utils'),
  sleep: jest.fn(async () => undefined)
}))

// The job pod's `tar cf -` is played back from `archive`; nothing reaches a cluster.
// With dropFirstCopy, the first exec sends part of the archive and then fails,
// as a copy does when its WebSocket drops mid-transfer.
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
      _command: string[],
      stdout: Writable,
      _stderr: Writable,
      _stdin: unknown,
      _tty: boolean,
      status: (s: { status: string; message?: string }) => void
    ): Promise<EventEmitter> {
      calls++
      const call = calls
      const socket = Object.assign(new EventEmitter(), {
        readyState: 1,
        ping: jest.fn(),
        close: jest.fn(),
        pause: jest.fn(),
        resume: jest.fn()
      })
      setImmediate(() => {
        if (dropFirstCopy && call === 1) {
          stdout.write(archive.subarray(0, Math.floor(archive.length * 0.9)))
          setTimeout(
            () => status({ status: 'Failure', message: 'connection dropped' }),
            100
          )
          return
        }
        stdout.write(archive)
        stdout.end()
        status({ status: 'Success' })
      })
      return socket
    }
  }
}))

async function tarOf(entries: Entry[]): Promise<Buffer> {
  const pack = tarStream.pack()
  const chunks: Buffer[] = []
  pack.on('data', (chunk: unknown) => chunks.push(chunk as Buffer))
  const done = new Promise<void>(resolve => pack.on('end', () => resolve()))
  for (const { body, ...header } of entries) {
    pack.entry(header, body ?? Buffer.alloc(0))
  }
  pack.finalize()
  await done
  return Buffer.concat(chunks)
}

describe('execCpFromPod retries', () => {
  let root: string
  const packDir = 'repo/.git/objects/pack'

  beforeAll(async () => {
    // A checkout as `tar cf -` lists it when .git comes first: git writes its
    // pack files read-only (0444), and the rest of the workspace follows.
    archive = await tarOf([
      { name: 'repo/', type: 'directory', mode: 0o755 },
      { name: 'repo/.git/', type: 'directory', mode: 0o755 },
      { name: 'repo/.git/objects/', type: 'directory', mode: 0o755 },
      { name: `${packDir}/`, type: 'directory', mode: 0o755 },
      {
        name: `${packDir}/pack-1.idx`,
        type: 'file',
        mode: 0o444,
        body: Buffer.alloc(4096, 1)
      },
      {
        name: `${packDir}/pack-1.pack`,
        type: 'file',
        mode: 0o444,
        body: Buffer.alloc(65536, 2)
      },
      {
        name: 'repo/large-file',
        type: 'file',
        mode: 0o644,
        body: Buffer.alloc(1024 * 1024, 3)
      }
    ])
  })

  beforeEach(() => {
    calls = 0
    dropFirstCopy = false
    ;(core.debug as jest.Mock).mockClear()
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'novolume-cp-retry-'))
    process.env.ACTIONS_RUNNER_KUBERNETES_NAMESPACE = 'runners'
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('copies the workspace in one attempt when nothing fails', async () => {
    await execCpFromPod('job-pod', '/__w/repo', root)

    expect(calls).toBe(1)
    expect(fs.statSync(path.join(root, 'repo', 'large-file')).size).toBe(
      1024 * 1024
    )
  })

  it('recovers on the next attempt when a copy drops after writing read-only files', async () => {
    dropFirstCopy = true

    await execCpFromPod('job-pod', '/__w/repo', root)

    expect(calls).toBe(2)
    expect(fs.readdirSync(path.join(root, packDir)).sort()).toEqual([
      'pack-1.idx',
      'pack-1.pack'
    ])
    expect(fs.statSync(path.join(root, 'repo', 'large-file')).size).toBe(
      1024 * 1024
    )
    const attempts = (core.debug as jest.Mock).mock.calls
      .map(c => String(c[0]))
      .filter(m => m.startsWith('Attempt '))
    expect(attempts).toHaveLength(1)
    expect(attempts[0]).toMatch(/connection dropped/)
  })

  it('cleans up the failed copy after the retry wait', async () => {
    dropFirstCopy = true
    const late = path.join(root, 'repo', 'late-write')
    // Stands in for a write from the failed attempt that lands during the wait.
    jest.mocked(sleep).mockImplementationOnce(async () => {
      fs.writeFileSync(late, '', { mode: 0o444 })
    })

    await execCpFromPod('job-pod', '/__w/repo', root)

    expect(calls).toBe(2)
    expect(fs.existsSync(late)).toBe(false)
  })
})
