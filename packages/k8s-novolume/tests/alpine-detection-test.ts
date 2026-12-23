import { execFileSync } from 'child_process'
import { EventEmitter } from 'events'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { isPodContainerAlpine } from '../src/k8s'

let releaseFile: string

// The detection script runs in a local shell, reading `releaseFile` in place of
// the job container's /etc/*release*; nothing reaches a cluster.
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
      [shell, flag, script]: string[],
      _stdout: unknown,
      _stderr: unknown,
      _stdin: unknown,
      _tty: boolean,
      status: (s: { status: string }) => void
    ): Promise<EventEmitter> {
      let result = 'Success'
      try {
        execFileSync(shell, [
          flag,
          script.replace('/etc/*release*', releaseFile)
        ])
      } catch {
        result = 'Failure'
      }
      setImmediate(() => status({ status: result }))
      return Object.assign(new EventEmitter(), {
        readyState: 3,
        ping: jest.fn(),
        close: jest.fn()
      })
    }
  }
}))

describe('alpine detection', () => {
  let dir: string

  beforeEach(() => {
    process.env.ACTIONS_RUNNER_KUBERNETES_NAMESPACE = 'default'
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'os-release-'))
    releaseFile = path.join(dir, 'os-release')
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it.each([
    ['ID=alpine', true],
    ['ID="alpine"', true],
    ["ID='alpine'", true],
    ['ID=debian', false],
    ['ID="debian"', false]
  ])('should check os-release with %s', async (id, expected) => {
    fs.writeFileSync(releaseFile, `NAME="Linux"\n${id}\nVERSION_ID="3.24"\n`)
    await expect(isPodContainerAlpine('pod', 'job')).resolves.toBe(expected)
  })
})
