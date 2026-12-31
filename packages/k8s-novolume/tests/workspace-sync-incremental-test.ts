import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { RunScriptStepArgs } from 'hooklib'
import { runScriptStep } from '../src/hooks/run-script-step'
import { spawnSync } from 'child_process'
import {
  actionsManifestCommand,
  copyActionsToPod,
  diffManifests,
  manifestCommand,
  parseManifest
} from '../src/hooks/workspace-sync'
import {
  execCpFromPod,
  execCpToPod,
  execPodOutput,
  execPodStep
} from '../src/k8s'
import { writeRunScript } from '../src/k8s/utils'

jest.mock('../src/k8s', () => ({
  execCpFromPod: jest.fn(),
  execCpToPod: jest.fn(),
  execPodOutput: jest.fn(),
  execPodStep: jest.fn()
}))

jest.mock('@actions/core', () => ({
  debug: jest.fn(),
  info: jest.fn()
}))

jest.mock('../src/k8s/utils', () => ({
  ...jest.requireActual('../src/k8s/utils'),
  writeRunScript: jest.fn()
}))

const PAST = Math.floor(Date.now() / 1000) - 600

// Mimics `stat -c '%f %s %Y %Z %i %n'` over the pod workspace. ctime cannot be
// set from Node, so the listing reports mtime for it.
function listPodWorkspace(workspace: string): string {
  const lines = [`${Math.floor(Date.now() / 1000)}`]
  const walk = (relative: string): void => {
    for (const name of fs.readdirSync(path.join(workspace, relative))) {
      const child = relative ? `${relative}/${name}` : name
      const stat = fs.lstatSync(path.join(workspace, child))
      const mtime = Math.floor(stat.mtimeMs / 1000)
      lines.push(
        `${stat.mode.toString(16)} ${stat.size} ${mtime} ${mtime} ${stat.ino} ./${child}`
      )
      if (stat.isDirectory()) {
        walk(child)
      }
    }
  }
  walk('')
  return `${lines.join('\n')}\nend of workspace listing\n`
}

// Answers actionsManifestCommand as the pod would: a listing limited to the
// directories that hold an action manifest, outside node_modules and .git.
function answerActionsMode(workspace: string, command: string): string {
  const full = listPodWorkspace(workspace).trimEnd().split('\n')
  const lines = full.slice(1, -1)
  const nameOf = (line: string): string => line.split(' ').slice(5).join(' ')
  if (!command.includes('found=$(find')) {
    throw new Error(`unexpected command: ${command}`)
  }
  const roots: string[] = []
  const found = lines
    .map(nameOf)
    .filter(name => /\/action\.ya?ml$/.test(name))
    .filter(name => !/(^|\/)(node_modules|\.git)\//.test(name))
    .map(name => path.posix.dirname(name))
  for (const dir of [...new Set(found)].sort()) {
    if (!roots.some(root => dir === root || dir.startsWith(`${root}/`))) {
      roots.push(dir)
    }
  }
  const kept = lines.filter(line =>
    roots.some(root => {
      const name = nameOf(line)
      return root === '.' || name === root || name.startsWith(`${root}/`)
    })
  )
  return `${[full[0], ...kept].join('\n')}\nend of workspace listing\n`
}

function age(target: string): void {
  const stat = fs.lstatSync(target)
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(target)) {
      age(path.join(target, name))
    }
  }
  if (!stat.isSymbolicLink()) {
    fs.utimesSync(target, PAST, PAST)
  }
}

describe('incremental workspace synchronization', () => {
  let root: string
  let runnerRoot: string
  let podRoot: string
  let podWorkspace: string
  let runnerWorkspace: string
  let args: RunScriptStepArgs
  const originalEnv = { ...process.env }
  const state = { jobPod: 'job-pod' }
  let uploadLimit: number | undefined

  const workspaceCopies = (): unknown[][] =>
    jest
      .mocked(execCpFromPod)
      .mock.calls.filter(call => call[1] === '/__w/repo')

  beforeEach(() => {
    jest.resetAllMocks()
    uploadLimit = undefined
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'novolume-incremental-'))
    runnerRoot = path.join(root, 'runner')
    podRoot = path.join(root, 'pod')
    podWorkspace = path.join(podRoot, 'repo')
    runnerWorkspace = path.join(runnerRoot, 'repo')
    for (const directory of [
      path.join(runnerWorkspace, 'repo'),
      path.join(runnerRoot, '_temp'),
      path.join(podWorkspace, 'repo', 'composite'),
      path.join(podWorkspace, 'repo', 'src'),
      path.join(podRoot, '_temp', '_runner_file_commands')
    ]) {
      fs.mkdirSync(directory, { recursive: true })
    }
    fs.writeFileSync(
      path.join(podWorkspace, 'repo', 'composite', 'action.yaml'),
      'runs:\n  using: composite\n'
    )
    fs.writeFileSync(path.join(podWorkspace, 'repo', 'src', 'a.txt'), 'a')
    fs.writeFileSync(path.join(podWorkspace, 'repo', 'src', 'b.txt'), 'b')
    age(podWorkspace)
    process.env.RUNNER_WORKSPACE = runnerWorkspace
    process.env.RUNNER_TEMP = path.join(runnerRoot, '_temp')
    delete process.env.ACTIONS_RUNNER_HOOK_WORKSPACE_SYNC
    args = {
      workingDirectory: '/__w/repo/repo',
      entryPoint: 'sh',
      entryPointArgs: ['-c', 'true']
    }
    jest.mocked(writeRunScript).mockImplementation(() => {
      const runnerPath = path.join(runnerRoot, '_temp', 'script.sh')
      fs.writeFileSync(runnerPath, 'true')
      return { runnerPath, containerPath: '/__w/_temp/script.sh' }
    })
    jest
      .mocked(execPodStep)
      .mockImplementation(async (command, _, __, stdin) => {
        const match = /^cat > \/__w\/(\S+) && .* -eq (\d+) \]$/.exec(
          command[2] ?? ''
        )
        if (match && stdin) {
          const chunks: Buffer[] = []
          for await (const chunk of stdin) {
            chunks.push(Buffer.from(chunk))
          }
          const data = Buffer.concat(chunks).subarray(0, uploadLimit)
          fs.writeFileSync(path.join(podRoot, match[1]), data)
          if (data.length !== Number(match[2])) {
            throw new Error('command terminated with exit code 1')
          }
        }
        return 0
      })
    jest.mocked(execCpToPod).mockResolvedValue(true)
    jest
      .mocked(execPodOutput)
      .mockImplementation(async () => listPodWorkspace(podWorkspace))
    jest
      .mocked(execCpFromPod)
      .mockImplementation(async (_, source, parent, __, fileList) => {
        const from = path.relative('/__w', source)
        if (!fileList) {
          await fs.promises.cp(
            path.join(podRoot, from),
            path.join(parent, path.basename(source)),
            { recursive: true, verbatimSymlinks: true }
          )
          return
        }
        const list = fs.readFileSync(
          path.join(podRoot, path.relative('/__w', fileList)),
          'utf8'
        )
        const base = path.join(podRoot, path.dirname(from))
        for (const entry of list.split('\n').filter(Boolean)) {
          const target = path.join(parent, entry)
          await fs.promises.mkdir(path.dirname(target), { recursive: true })
          await fs.promises.cp(path.join(base, entry), target, {
            verbatimSymlinks: true
          })
        }
      })
  })

  afterEach(() => {
    process.env = { ...originalEnv }
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('copies the whole workspace once, then nothing for an unchanged step', async () => {
    await runScriptStep(args, state)
    expect(workspaceCopies()).toHaveLength(1)
    expect(workspaceCopies()[0][4]).toBeUndefined()

    jest.mocked(execCpFromPod).mockClear()
    await runScriptStep(args, state)

    expect(workspaceCopies()).toHaveLength(0)
    expect(
      fs.readFileSync(
        path.join(runnerWorkspace, 'repo', 'composite', 'action.yaml'),
        'utf8'
      )
    ).toContain('using: composite')
  })

  it('copies changed and new files and removes deleted ones', async () => {
    await runScriptStep(args, state)
    fs.writeFileSync(path.join(podWorkspace, 'repo', 'src', 'a.txt'), 'A2')
    fs.rmSync(path.join(podWorkspace, 'repo', 'src', 'b.txt'))
    fs.rmSync(path.join(podWorkspace, 'repo', 'composite'), {
      recursive: true
    })
    fs.mkdirSync(path.join(podWorkspace, 'repo', 'new', 'nested'), {
      recursive: true
    })
    fs.writeFileSync(
      path.join(podWorkspace, 'repo', 'new', 'nested', 'c.txt'),
      'c'
    )
    fs.mkdirSync(path.join(podWorkspace, 'repo', 'empty'))

    jest.mocked(execCpFromPod).mockClear()
    await runScriptStep(args, state)

    expect(workspaceCopies()).toHaveLength(1)
    expect(workspaceCopies()[0][4]).toBe('/__w/.workspace-sync-list')
    const runnerRepo = path.join(runnerWorkspace, 'repo')
    expect(fs.readFileSync(path.join(runnerRepo, 'src', 'a.txt'), 'utf8')).toBe(
      'A2'
    )
    expect(fs.existsSync(path.join(runnerRepo, 'src', 'b.txt'))).toBe(false)
    expect(fs.existsSync(path.join(runnerRepo, 'composite'))).toBe(false)
    expect(
      fs.readFileSync(path.join(runnerRepo, 'new', 'nested', 'c.txt'), 'utf8')
    ).toBe('c')
    expect(fs.statSync(path.join(runnerRepo, 'empty')).isDirectory()).toBe(true)
    expect(
      fs.readdirSync(runnerRoot).some(name => name.startsWith('.workspace-'))
    ).toBe(false)
  })

  it('replaces a directory that became a file and a file that became a directory', async () => {
    await runScriptStep(args, state)
    fs.rmSync(path.join(podWorkspace, 'repo', 'composite'), {
      recursive: true
    })
    fs.writeFileSync(path.join(podWorkspace, 'repo', 'composite'), 'file')
    fs.rmSync(path.join(podWorkspace, 'repo', 'src', 'a.txt'))
    fs.mkdirSync(path.join(podWorkspace, 'repo', 'src', 'a.txt'))
    fs.writeFileSync(
      path.join(podWorkspace, 'repo', 'src', 'a.txt', 'inner'),
      'inner'
    )

    await runScriptStep(args, state)

    const runnerRepo = path.join(runnerWorkspace, 'repo')
    expect(fs.readFileSync(path.join(runnerRepo, 'composite'), 'utf8')).toBe(
      'file'
    )
    expect(
      fs.readFileSync(path.join(runnerRepo, 'src', 'a.txt', 'inner'), 'utf8')
    ).toBe('inner')
  })

  it('applies directory permissions as a full copy would', async () => {
    await runScriptStep(args, state)
    const umask = process.umask()
    fs.chmodSync(path.join(podWorkspace, 'repo', 'src'), 0o750)
    fs.mkdirSync(path.join(podWorkspace, 'repo', 'private'))
    fs.writeFileSync(path.join(podWorkspace, 'repo', 'private', 'key'), 'k')
    fs.chmodSync(path.join(podWorkspace, 'repo', 'private'), 0o700)

    await runScriptStep(args, state)

    const mode = (dir: string): number =>
      fs.statSync(path.join(runnerWorkspace, 'repo', dir)).mode & 0o777
    expect(mode('src')).toBe(0o750 & ~umask)
    expect(mode('private')).toBe(0o700 & ~umask)
    expect(
      fs.readFileSync(
        path.join(runnerWorkspace, 'repo', 'private', 'key'),
        'utf8'
      )
    ).toBe('k')
  })

  it('does not write through a runner-side symlink in a changed path', async () => {
    await runScriptStep(args, state)
    const outside = path.join(root, 'outside')
    fs.mkdirSync(outside)
    const runnerSrc = path.join(runnerWorkspace, 'repo', 'src')
    fs.rmSync(runnerSrc, { recursive: true })
    fs.symlinkSync(outside, runnerSrc, 'dir')
    fs.writeFileSync(path.join(podWorkspace, 'repo', 'src', 'a.txt'), 'A2')

    await runScriptStep(args, state)

    expect(fs.readdirSync(outside)).toEqual([])
    expect(fs.lstatSync(runnerSrc).isDirectory()).toBe(true)
    expect(fs.readFileSync(path.join(runnerSrc, 'a.txt'), 'utf8')).toBe('A2')
  })

  it('does not remove files through a runner-side symlink', async () => {
    await runScriptStep(args, state)
    const outside = path.join(root, 'outside')
    fs.mkdirSync(outside)
    fs.writeFileSync(path.join(outside, 'b.txt'), 'keep')
    const runnerSrc = path.join(runnerWorkspace, 'repo', 'src')
    fs.rmSync(runnerSrc, { recursive: true })
    fs.symlinkSync(outside, runnerSrc, 'dir')
    fs.rmSync(path.join(podWorkspace, 'repo', 'src', 'b.txt'))

    await runScriptStep(args, state)

    expect(fs.readFileSync(path.join(outside, 'b.txt'), 'utf8')).toBe('keep')
    expect(fs.lstatSync(runnerSrc).isDirectory()).toBe(true)
    expect(fs.existsSync(path.join(runnerSrc, 'b.txt'))).toBe(false)
    expect(fs.readFileSync(path.join(runnerSrc, 'a.txt'), 'utf8')).toBe('a')
  })

  it('copies the whole workspace when a runner directory went missing', async () => {
    await runScriptStep(args, state)
    const runnerSrc = path.join(runnerWorkspace, 'repo', 'src')
    fs.rmSync(runnerSrc, { recursive: true })
    fs.writeFileSync(path.join(podWorkspace, 'repo', 'src', 'a.txt'), 'A2')
    jest.mocked(execCpFromPod).mockClear()

    await runScriptStep(args, state)

    const copies = workspaceCopies()
    expect(copies[copies.length - 1][4]).toBeUndefined()
    expect(fs.readFileSync(path.join(runnerSrc, 'a.txt'), 'utf8')).toBe('A2')
    expect(fs.readFileSync(path.join(runnerSrc, 'b.txt'), 'utf8')).toBe('b')
  })

  it('drops a changed entry that the copy leaves out', async () => {
    await runScriptStep(args, state)
    fs.writeFileSync(path.join(podWorkspace, 'repo', 'src', 'a.txt'), 'A2')
    // A pod-local symlink filtered out of the archive is never copied.
    jest
      .mocked(execCpFromPod)
      .mockImplementationOnce(async () => undefined)
      .mockImplementationOnce(async () => undefined)

    await runScriptStep(args, state)

    expect(
      fs.existsSync(path.join(runnerWorkspace, 'repo', 'src', 'a.txt'))
    ).toBe(false)
    expect(
      fs.existsSync(path.join(runnerWorkspace, 'repo', 'src', 'b.txt'))
    ).toBe(true)
  })

  it('falls back to a full copy when listing the pod workspace fails', async () => {
    await runScriptStep(args, state)
    fs.writeFileSync(path.join(podWorkspace, 'repo', 'src', 'a.txt'), 'A2')
    jest
      .mocked(execPodOutput)
      .mockClear()
      .mockRejectedValueOnce(new Error('stat: not found'))
    jest.mocked(execCpFromPod).mockClear()

    await runScriptStep(args, state)

    // A failing command fails again: no retry, straight to the full copy.
    expect(execPodOutput).toHaveBeenCalledTimes(1)
    expect(workspaceCopies()).toHaveLength(1)
    expect(workspaceCopies()[0][4]).toBeUndefined()
    expect(
      fs.readFileSync(
        path.join(runnerWorkspace, 'repo', 'src', 'a.txt'),
        'utf8'
      )
    ).toBe('A2')

    // Without a listing there is no trusted state, so the next step is full too.
    jest.mocked(execCpFromPod).mockClear()
    await runScriptStep(args, state)
    expect(workspaceCopies()).toHaveLength(1)
    expect(workspaceCopies()[0][4]).toBeUndefined()
  })

  it('retries a listing that lost its tail instead of deleting files', async () => {
    await runScriptStep(args, state)
    fs.writeFileSync(path.join(podWorkspace, 'repo', 'src', 'a.txt'), 'A2')
    const complete = listPodWorkspace(podWorkspace)
    // Cut at a line boundary: every later entry would look deleted.
    const cut = complete.slice(
      0,
      complete.indexOf('\n', complete.length / 2) + 1
    )
    jest.mocked(execPodOutput).mockResolvedValueOnce(cut)
    jest.mocked(execCpFromPod).mockClear()

    await runScriptStep(args, state)

    expect(execPodOutput).toHaveBeenCalledTimes(3)
    expect(workspaceCopies()).toHaveLength(1)
    expect(workspaceCopies()[0][4]).toBe('/__w/.workspace-sync-list')
    const runnerRepo = path.join(runnerWorkspace, 'repo')
    expect(fs.readFileSync(path.join(runnerRepo, 'src', 'a.txt'), 'utf8')).toBe(
      'A2'
    )
    expect(fs.readFileSync(path.join(runnerRepo, 'src', 'b.txt'), 'utf8')).toBe(
      'b'
    )
    expect(
      fs.existsSync(path.join(runnerRepo, 'composite', 'action.yaml'))
    ).toBe(true)
  })

  it('copies the whole workspace when every listing is incomplete', async () => {
    await runScriptStep(args, state)
    const complete = listPodWorkspace(podWorkspace)
    const cut = complete.slice(
      0,
      complete.indexOf('\n', complete.length / 2) + 1
    )
    jest.mocked(execPodOutput).mockResolvedValue(cut)
    jest.mocked(execCpFromPod).mockClear()

    await runScriptStep(args, state)

    expect(workspaceCopies()).toHaveLength(1)
    expect(workspaceCopies()[0][4]).toBeUndefined()
    expect(
      fs.readFileSync(
        path.join(runnerWorkspace, 'repo', 'src', 'b.txt'),
        'utf8'
      )
    ).toBe('b')
  })

  it('copies the whole workspace when the file list arrives short', async () => {
    await runScriptStep(args, state)
    fs.writeFileSync(path.join(podWorkspace, 'repo', 'src', 'a.txt'), 'A2')
    fs.writeFileSync(path.join(podWorkspace, 'repo', 'src', 'b.txt'), 'B2')
    uploadLimit = 'repo/repo/src/a.txt\n'.length
    jest.mocked(execCpFromPod).mockClear()

    await runScriptStep(args, state)

    expect(workspaceCopies()).toHaveLength(1)
    expect(workspaceCopies()[0][4]).toBeUndefined()
    const runnerSrc = path.join(runnerWorkspace, 'repo', 'src')
    expect(fs.readFileSync(path.join(runnerSrc, 'a.txt'), 'utf8')).toBe('A2')
    expect(fs.readFileSync(path.join(runnerSrc, 'b.txt'), 'utf8')).toBe('B2')
  })

  it('falls back to a full copy when the changed copy fails', async () => {
    await runScriptStep(args, state)
    fs.writeFileSync(path.join(podWorkspace, 'repo', 'src', 'a.txt'), 'A2')
    jest
      .mocked(execCpFromPod)
      .mockClear()
      .mockRejectedValueOnce(new Error('tar failed'))

    await runScriptStep(args, state)

    expect(workspaceCopies()).toHaveLength(2)
    expect(workspaceCopies()[1][4]).toBeUndefined()
    expect(
      fs.readFileSync(
        path.join(runnerWorkspace, 'repo', 'src', 'a.txt'),
        'utf8'
      )
    ).toBe('A2')
  })

  it('copies the whole workspace for a different job pod', async () => {
    await runScriptStep(args, state)
    jest.mocked(execCpFromPod).mockClear()

    await runScriptStep(args, { jobPod: 'other-pod' })

    expect(workspaceCopies()).toHaveLength(1)
    expect(workspaceCopies()[0][4]).toBeUndefined()
  })

  it('always copies the whole workspace when asked to', async () => {
    process.env.ACTIONS_RUNNER_HOOK_WORKSPACE_SYNC = 'full'
    await runScriptStep(args, state)
    jest.mocked(execCpFromPod).mockClear()

    await runScriptStep(args, state)

    expect(execPodOutput).not.toHaveBeenCalled()
    expect(workspaceCopies()).toHaveLength(1)
  })
})

describe('actions-only workspace synchronization', () => {
  let root: string
  let podWorkspace: string
  let runnerWorkspace: string
  const originalEnv = { ...process.env }
  const state = { jobPod: 'job-pod' }
  const args: RunScriptStepArgs = {
    workingDirectory: '/__w/repo/repo',
    entryPoint: 'sh',
    entryPointArgs: ['-c', 'true']
  }

  beforeEach(() => {
    jest.resetAllMocks()
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'novolume-actions-'))
    const runnerRoot = path.join(root, 'runner')
    const podRoot = path.join(root, 'pod')
    podWorkspace = path.join(podRoot, 'repo')
    runnerWorkspace = path.join(runnerRoot, 'repo')
    for (const directory of [
      runnerWorkspace,
      path.join(runnerRoot, '_temp'),
      path.join(podWorkspace, 'repo', '.github', 'actions', 'setup'),
      path.join(podWorkspace, 'repo', 'node_modules', 'pkg'),
      path.join(podWorkspace, 'repo', 'src')
    ]) {
      fs.mkdirSync(directory, { recursive: true })
    }
    fs.writeFileSync(
      path.join(
        podWorkspace,
        'repo',
        '.github',
        'actions',
        'setup',
        'action.yml'
      ),
      'runs:\n  using: composite\n'
    )
    fs.writeFileSync(
      path.join(podWorkspace, 'repo', '.github', 'actions', 'setup', 'run.sh'),
      'echo setup'
    )
    fs.writeFileSync(
      path.join(podWorkspace, 'repo', 'node_modules', 'pkg', 'index.js'),
      '1'
    )
    fs.writeFileSync(path.join(podWorkspace, 'repo', 'src', 'a.txt'), 'a')
    age(podWorkspace)
    process.env.RUNNER_WORKSPACE = runnerWorkspace
    process.env.RUNNER_TEMP = path.join(runnerRoot, '_temp')
    process.env.ACTIONS_RUNNER_HOOK_WORKSPACE_SYNC = 'actions'
    jest.mocked(writeRunScript).mockImplementation(() => {
      const runnerPath = path.join(runnerRoot, '_temp', 'script.sh')
      fs.writeFileSync(runnerPath, 'true')
      return { runnerPath, containerPath: '/__w/_temp/script.sh' }
    })
    jest
      .mocked(execPodStep)
      .mockImplementation(async (command, _, __, stdin) => {
        const match = /^cat > \/__w\/(\S+) && /.exec(command[2] ?? '')
        if (match && stdin) {
          const chunks: Buffer[] = []
          for await (const chunk of stdin) {
            chunks.push(Buffer.from(chunk))
          }
          fs.writeFileSync(path.join(podRoot, match[1]), Buffer.concat(chunks))
        }
        return 0
      })
    jest
      .mocked(execPodOutput)
      .mockImplementation(async (_, __, command) =>
        answerActionsMode(podWorkspace, command[2])
      )
    jest
      .mocked(execCpFromPod)
      .mockImplementation(async (_, source, parent, __, fileList) => {
        if (!fileList) {
          return
        }
        const list = fs.readFileSync(
          path.join(podRoot, path.relative('/__w', fileList)),
          'utf8'
        )
        for (const entry of list.split('\n').filter(Boolean)) {
          const target = path.join(parent, entry)
          await fs.promises.mkdir(path.dirname(target), { recursive: true })
          await fs.promises.cp(path.join(podRoot, entry), target, {
            recursive: true,
            verbatimSymlinks: true
          })
        }
      })
  })

  afterEach(() => {
    process.env = { ...originalEnv }
    fs.rmSync(root, { recursive: true, force: true })
  })

  const runnerAction = (): string =>
    path.join(runnerWorkspace, 'repo', '.github', 'actions', 'setup')

  it('copies only action directories, never the whole workspace', async () => {
    await runScriptStep(args, state)

    expect(
      jest
        .mocked(execCpFromPod)
        .mock.calls.filter(call => !call[4] && call[1] === '/__w/repo')
    ).toHaveLength(0)
    expect(
      fs.readFileSync(path.join(runnerAction(), 'action.yml'), 'utf8')
    ).toContain('composite')
    expect(fs.readFileSync(path.join(runnerAction(), 'run.sh'), 'utf8')).toBe(
      'echo setup'
    )
    expect(fs.existsSync(path.join(runnerWorkspace, 'repo', 'src'))).toBe(false)
    expect(
      fs.existsSync(path.join(runnerWorkspace, 'repo', 'node_modules'))
    ).toBe(false)
  })

  it('copies a changed action file and removes a deleted action', async () => {
    await runScriptStep(args, state)
    const podAction = path.join(
      podWorkspace,
      'repo',
      '.github',
      'actions',
      'setup'
    )
    fs.writeFileSync(path.join(podAction, 'run.sh'), 'echo changed')
    fs.writeFileSync(path.join(podWorkspace, 'repo', 'src', 'a.txt'), 'A2')
    jest.mocked(execCpFromPod).mockClear()

    await runScriptStep(args, state)

    expect(fs.readFileSync(path.join(runnerAction(), 'run.sh'), 'utf8')).toBe(
      'echo changed'
    )
    expect(fs.existsSync(path.join(runnerWorkspace, 'repo', 'src'))).toBe(false)

    fs.rmSync(podAction, { recursive: true })
    await runScriptStep(args, state)
    expect(fs.existsSync(runnerAction())).toBe(false)
  })

  it('lists the pod workspace with one exec per step', async () => {
    await runScriptStep(args, state)
    jest.mocked(execPodOutput).mockClear()

    await runScriptStep(args, state)

    expect(execPodOutput).toHaveBeenCalledTimes(1)
  })

  it('copies nothing back when the workspace has no action', async () => {
    fs.rmSync(path.join(podWorkspace, 'repo', '.github'), { recursive: true })

    await runScriptStep(args, state)

    expect(
      jest
        .mocked(execCpFromPod)
        .mock.calls.filter(call => call[1] === '/__w/repo')
    ).toHaveLength(0)
  })
})

// The listing needs GNU or BusyBox stat -c, which macOS stat lacks.
const hasStatC = spawnSync('stat', ['-c', '%s', '.']).status === 0

describe('action directory listing', () => {
  let workspace: string

  const list = (): { status: number | null; names: string[] } => {
    const result = spawnSync('sh', ['-c', actionsManifestCommand(workspace)], {
      encoding: 'utf8'
    })
    const lines = result.stdout.split('\n').filter(Boolean)
    if (result.status === 0) {
      expect(lines.pop()).toBe('end of workspace listing')
      lines.shift()
    }
    return {
      status: result.status,
      names: lines.map(line => line.split(' ').slice(5).join(' ')).sort()
    }
  }
  const write = (relative: string): void => {
    fs.mkdirSync(path.dirname(path.join(workspace, relative)), {
      recursive: true
    })
    fs.writeFileSync(path.join(workspace, relative), 'x')
  }

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'novolume-actions-list-'))
  })

  afterEach(() => {
    fs.rmSync(workspace, { recursive: true, force: true })
  })

  const shellIt = hasStatC ? it : it.skip

  shellIt(
    'lists each action directory once, outside node_modules and .git',
    () => {
      write('a/action.yml')
      write('a/run.sh')
      write('a/inner/action.yaml')
      write('b c/action.yml')
      write('node_modules/x/action.yml')
      write('.git/action.yml')
      write('src/file')
      fs.mkdirSync(path.join(workspace, 'd'))
      fs.symlinkSync('../a/action.yml', path.join(workspace, 'd', 'action.yml'))

      expect(list()).toEqual({
        status: 0,
        names: [
          './a',
          './a/action.yml',
          './a/inner',
          './a/inner/action.yaml',
          './a/run.sh',
          './b c',
          './b c/action.yml',
          './d',
          './d/action.yml'
        ]
      })
    }
  )

  shellIt('lists nothing when the workspace has no action', () => {
    write('src/file')
    expect(list()).toEqual({ status: 0, names: [] })
  })

  shellIt('lists the whole workspace for an action at its root', () => {
    write('action.yml')
    write('x/file')
    expect(list().names).toEqual(['./action.yml', './x', './x/file'])
  })

  shellIt('refuses a file name with a newline', () => {
    write('a/action.yml')
    write('a/bad\nname')
    expect(list().status).toBe(3)
  })

  it('runs the search and the listing in one command', () => {
    const command = actionsManifestCommand('/__w/repo')
    expect(command).toContain('-name node_modules -o -name .git')
    expect(command).toContain('-type f -o -type l')
    expect(command).toContain('end of workspace listing')
  })
})

describe('copying _actions to the job pod', () => {
  let root: string
  let actions: string

  beforeEach(() => {
    jest.resetAllMocks()
    jest.mocked(execCpToPod).mockResolvedValue(true)
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'novolume-actions-copy-'))
    actions = path.join(root, '_actions')
    fs.mkdirSync(path.join(actions, 'owner', 'action', 'v1'), {
      recursive: true
    })
    fs.writeFileSync(
      path.join(actions, 'owner', 'action', 'v1', 'action.yml'),
      'x'
    )
  })

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('copies again only after a change or for another pod', async () => {
    await copyActionsToPod('pod-a', actions, root)
    await copyActionsToPod('pod-a', actions, root)
    expect(execCpToPod).toHaveBeenCalledTimes(1)

    fs.mkdirSync(path.join(actions, 'owner', 'other', 'v2'), {
      recursive: true
    })
    await copyActionsToPod('pod-a', actions, root)
    expect(execCpToPod).toHaveBeenCalledTimes(2)

    await copyActionsToPod('pod-b', actions, root)
    expect(execCpToPod).toHaveBeenCalledTimes(3)
  })

  it('copies again when the last copy did not verify', async () => {
    jest.mocked(execCpToPod).mockResolvedValueOnce(false)
    await copyActionsToPod('pod-a', actions, root)
    await copyActionsToPod('pod-a', actions, root)
    await copyActionsToPod('pod-a', actions, root)
    expect(execCpToPod).toHaveBeenCalledTimes(2)
  })

  it('copies again after a same-size rewrite behind a future timestamp', async () => {
    const future = new Date(Date.now() + 365 * 24 * 3600 * 1000)
    const ahead = path.join(actions, 'owner', 'action', 'v1', 'ahead.txt')
    fs.writeFileSync(ahead, 'a')
    fs.utimesSync(ahead, future, future)
    const file = path.join(actions, 'owner', 'action', 'v1', 'action.yml')
    await copyActionsToPod('pod-a', actions, root)

    fs.writeFileSync(file, 'y')
    await copyActionsToPod('pod-a', actions, root)
    expect(execCpToPod).toHaveBeenCalledTimes(2)
  })

  it('copies again when the last copy failed', async () => {
    jest.mocked(execCpToPod).mockRejectedValueOnce(new Error('copy failed'))
    await expect(copyActionsToPod('pod-a', actions, root)).rejects.toThrow()
    await copyActionsToPod('pod-a', actions, root)
    expect(execCpToPod).toHaveBeenCalledTimes(2)
  })
})

describe('workspace listing', () => {
  const parseListing = (listing: string) =>
    parseManifest(`${listing}\nend of workspace listing\n`)
  const entry = (mode: string, mtime: number, ino: number, name: string) =>
    `${mode} 1 ${mtime} ${mtime} ${ino} ./${name}`

  it('treats files written in the same second as the listing as changed', () => {
    const previous = parseListing(
      ['100', entry('81a4', 100, 1, 'same'), entry('81a4', 50, 2, 'old')].join(
        '\n'
      )
    )
    const next = parseListing(
      ['200', entry('81a4', 100, 1, 'same'), entry('81a4', 50, 2, 'old')].join(
        '\n'
      )
    )

    expect(diffManifests(previous, next)).toEqual({
      copy: ['same'],
      directories: [],
      remove: []
    })
  })

  it('lists a directory whose permissions changed', () => {
    const previous = parseListing(
      ['100', entry('41ed', 50, 1, 'dir')].join('\n')
    )
    const next = parseListing(['200', entry('41e8', 50, 1, 'dir')].join('\n'))

    expect(diffManifests(previous, next).directories).toEqual([
      { path: 'dir', mode: 0o750 }
    ])
  })

  it('removes only the top of a deleted tree', () => {
    const previous = parseListing(
      [
        '100',
        entry('41ed', 50, 1, 'dir'),
        entry('41ed', 50, 2, 'dir/sub'),
        entry('81a4', 50, 3, 'dir/sub/file')
      ].join('\n')
    )
    const next = parseListing('200\n')

    expect(diffManifests(previous, next).remove).toEqual(['dir'])
  })

  it('keeps a directory that still holds listed entries', () => {
    const previous = parseListing(
      [
        '100',
        entry('41ed', 50, 1, 'a'),
        entry('81a4', 50, 2, 'a/action.yml'),
        entry('81a4', 50, 3, 'a/run.sh'),
        entry('41ed', 50, 4, 'a/b'),
        entry('81a4', 50, 5, 'a/b/action.yml')
      ].join('\n')
    )
    const next = parseListing(
      [
        '200',
        entry('41ed', 50, 4, 'a/b'),
        entry('81a4', 50, 5, 'a/b/action.yml')
      ].join('\n')
    )

    expect(diffManifests(previous, next)).toEqual({
      copy: [],
      directories: [],
      remove: ['a/action.yml', 'a/run.sh']
    })
  })

  it('rejects paths that leave the workspace', () => {
    expect(() =>
      parseListing(['100', entry('81a4', 50, 1, '../escape')].join('\n'))
    ).toThrow('Unexpected workspace path')
  })

  it('parses files with timestamps before 1970', () => {
    const manifest = parseListing(
      ['100', '81a4 1 -86400 -86400 1 ./old'].join('\n')
    )
    expect(manifest.entries.get('old')?.mtime).toBe(-86400)
  })

  it('rejects a listing without its end line', () => {
    expect(() =>
      parseManifest(['100', entry('81a4', 50, 1, 'f')].join('\n'))
    ).toThrow('Workspace listing is incomplete')
  })

  it('lists the workspace with one entry per line', () => {
    expect(manifestCommand('/__w/repo')).toContain(
      "find . ! -path . -exec stat -c '%f %s %Y %Z %i %n' {} +"
    )
  })
})
