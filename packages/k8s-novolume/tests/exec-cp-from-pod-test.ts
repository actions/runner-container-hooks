import { EventEmitter } from 'events'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { Writable } from 'stream'
import tarStream from 'tar-stream'
import { execCpFromPod } from '../src/k8s'

type Entry = {
  name: string
  type: 'directory' | 'file' | 'symlink'
  linkname?: string
  body?: string
}

let archive: Buffer

jest.mock('@actions/core', () => ({
  debug: jest.fn(),
  warning: jest.fn()
}))

jest.mock('../src/k8s/utils', () => ({
  ...jest.requireActual('../src/k8s/utils'),
  sleep: jest.fn(async () => undefined)
}))

// The job pod's `tar cf -` is played back from `archive`; nothing reaches a cluster.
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
      status: (s: { status: string }) => void
    ): Promise<EventEmitter> {
      const socket = Object.assign(new EventEmitter(), {
        readyState: 1,
        ping: jest.fn(),
        close: jest.fn(),
        pause: jest.fn(),
        resume: jest.fn()
      })
      setImmediate(() => {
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
    pack.entry(header, body ?? '')
  }
  pack.finalize()
  await done
  return Buffer.concat(chunks)
}

describe('execCpFromPod', () => {
  let root: string

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'novolume-cp-from-pod-'))
    process.env.ACTIONS_RUNNER_KUBERNETES_NAMESPACE = 'runners'
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('copies a workspace with a venv without extracting its external interpreter link', async () => {
    archive = await tarOf([
      { name: 'repo/', type: 'directory' },
      { name: 'repo/.venv/', type: 'directory' },
      { name: 'repo/.venv/bin/', type: 'directory' },
      {
        name: 'repo/.venv/bin/python',
        type: 'symlink',
        linkname: '/usr/bin/python3'
      },
      { name: 'repo/.venv/bin/python3', type: 'symlink', linkname: 'python' },
      {
        name: 'repo/action.yaml',
        type: 'file',
        body: 'runs:\n  using: composite\n'
      }
    ])

    await execCpFromPod('job-pod', '/__w/repo', root, 'repo')

    const bin = path.join(root, 'repo', '.venv', 'bin')
    expect(
      fs.lstatSync(path.join(bin, 'python'), { throwIfNoEntry: false })
    ).toBeUndefined()
    expect(fs.readlinkSync(path.join(bin, 'python3'))).toBe('python')
    expect(
      fs.readFileSync(path.join(root, 'repo', 'action.yaml'), 'utf8')
    ).toBe('runs:\n  using: composite\n')
  })

  it.each([true, false])(
    'copies a relative symlink chain (target first: %s)',
    async targetFirst => {
      const target: Entry = {
        name: 'repo/log/latest_build',
        type: 'symlink',
        linkname: 'build_1'
      }
      const chained: Entry = {
        name: 'repo/log/latest',
        type: 'symlink',
        linkname: 'latest_build'
      }
      archive = await tarOf([
        { name: 'repo/', type: 'directory' },
        { name: 'repo/log/', type: 'directory' },
        { name: 'repo/log/build_1/', type: 'directory' },
        { name: 'repo/log/build_1/events.log', type: 'file', body: 'events' },
        ...(targetFirst ? [target, chained] : [chained, target])
      ])

      await execCpFromPod('job-pod', '/__w/repo', root, 'repo')

      const log = path.join(root, 'repo', 'log')
      expect(fs.readlinkSync(path.join(log, 'latest_build'))).toBe('build_1')
      if (targetFirst) {
        expect(
          fs.lstatSync(path.join(log, 'latest'), { throwIfNoEntry: false })
        ).toBeUndefined()
      } else {
        expect(fs.readlinkSync(path.join(log, 'latest'))).toBe('latest_build')
      }
      expect(
        fs.readFileSync(path.join(log, 'build_1', 'events.log'), 'utf8')
      ).toBe('events')
    }
  )

  it('skips a link whose target has a symlinked parent', async () => {
    archive = await tarOf([
      { name: 'repo/', type: 'directory' },
      { name: 'repo/real/', type: 'directory' },
      { name: 'repo/alias', type: 'symlink', linkname: 'real' },
      { name: 'repo/link', type: 'symlink', linkname: 'alias/missing' }
    ])

    await execCpFromPod('job-pod', '/__w/repo', root, 'repo')

    expect(fs.readlinkSync(path.join(root, 'repo', 'alias'))).toBe('real')
    expect(
      fs.lstatSync(path.join(root, 'repo', 'link'), { throwIfNoEntry: false })
    ).toBeUndefined()
  })

  it('still refuses to write through a symlinked directory', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'novolume-outside-'))
    try {
      archive = await tarOf([
        { name: 'repo/', type: 'directory' },
        { name: 'repo/escape', type: 'symlink', linkname: outside },
        { name: 'repo/escape/pwned', type: 'file', body: 'x' }
      ])

      await expect(execCpFromPod('job-pod', '/__w/repo', root)).rejects.toThrow(
        'execCpFromPod failed'
      )
      expect(fs.readdirSync(outside)).toEqual([])
    } finally {
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })
})
