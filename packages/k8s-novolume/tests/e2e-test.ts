import * as fs from 'fs'
import {
  cleanupJob,
  prepareJob,
  runContainerStep,
  runScriptStep
} from '../src/hooks'
import { TestHelper } from './test-setup'
import { RunContainerStepArgs, RunScriptStepArgs } from 'hooklib'
import { execPodStep } from '../src/k8s'
import { JOB_CONTAINER_NAME } from '../src/hooks/constants'
import { join } from 'path'

jest.useRealTimers()

let testHelper: TestHelper

let prepareJobData: any

let prepareJobOutputFilePath: string
describe('e2e', () => {
  beforeEach(async () => {
    testHelper = new TestHelper()
    await testHelper.initialize()

    prepareJobData = testHelper.getPrepareJobDefinition()
    prepareJobOutputFilePath = testHelper.createFile('prepare-job-output.json')
  })
  afterEach(async () => {
    await testHelper.cleanup()
  })

  it('runs script and container steps when the job workspace has a pod-local symlink', async () => {
    const workspace = process.env.GITHUB_WORKSPACE as string
    const interpreter = join(workspace, 'interpreter')
    fs.symlinkSync('/usr/bin/python3', interpreter)

    await expect(
      prepareJob(prepareJobData.args, prepareJobOutputFilePath)
    ).resolves.not.toThrow()

    const scriptStepData = testHelper.getRunScriptStepDefinition()

    const prepareJobOutputJson = fs.readFileSync(prepareJobOutputFilePath)
    const prepareJobOutputData = JSON.parse(prepareJobOutputJson.toString())

    await expect(
      runScriptStep(
        scriptStepData.args as RunScriptStepArgs,
        prepareJobOutputData.state
      )
    ).resolves.not.toThrow()

    expect(fs.lstatSync(interpreter, { throwIfNoEntry: false })).toBeUndefined()
    await expect(
      execPodStep(
        ['test', '-L', '/__w/repo/repo/interpreter'],
        prepareJobOutputData.state.jobPod,
        JOB_CONTAINER_NAME
      )
    ).resolves.toBe(0)

    const runContainerStepData = testHelper.getRunContainerStepDefinition()

    await expect(
      runContainerStep(runContainerStepData.args as RunContainerStepArgs)
    ).resolves.not.toThrow()

    await expect(cleanupJob()).resolves.not.toThrow()
  })
})
