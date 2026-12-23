import { execFileSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { isContainerAlpine } from '../src/dockerCommands/container'

let releaseFile: string

// The detection script runs in a local shell, reading `releaseFile` in place of
// the job container's /etc/*release*; no Docker daemon is needed.
jest.mock('@actions/exec', () => ({
  getExecOutput: async (_command: string, args: string[]) => {
    const [shell, flag, script] = args.slice(2)
    let exitCode = 0
    try {
      execFileSync(shell, [flag, script.replace('/etc/*release*', releaseFile)])
    } catch {
      exitCode = 1
    }
    return { exitCode, stdout: '', stderr: '' }
  }
}))

describe('alpine detection', () => {
  let dir: string

  beforeEach(() => {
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
    await expect(isContainerAlpine('container')).resolves.toBe(expected)
  })
})
