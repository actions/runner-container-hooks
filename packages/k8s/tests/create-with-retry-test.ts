import { createWithRetry } from '../src/k8s/utils'

const fast = { attempts: 3, timeoutMs: 50, backoffMs: 1 }
const reset = Object.assign(new Error('read ECONNRESET'), {
  code: 'ECONNRESET'
})
const apiError = (code: number) =>
  Object.assign(new Error(`HTTP ${code}`), { code })

describe('createWithRetry', () => {
  it('retries a connection reset', async () => {
    const create = jest
      .fn()
      .mockRejectedValueOnce(reset)
      .mockResolvedValue('pod')
    await expect(createWithRetry(create, jest.fn(), fast)).resolves.toBe('pod')
    expect(create).toHaveBeenCalledTimes(2)
  })

  it('retries a hung request after the timeout', async () => {
    const create = jest
      .fn()
      .mockReturnValueOnce(new Promise(() => {}))
      .mockResolvedValue('pod')
    await expect(createWithRetry(create, jest.fn(), fast)).resolves.toBe('pod')
  })

  it('reads the existing pod when a retry gets 409', async () => {
    const create = jest
      .fn()
      .mockRejectedValueOnce(reset)
      .mockRejectedValue(apiError(409))
    const read = jest.fn().mockResolvedValue('existing')
    await expect(createWithRetry(create, read, fast)).resolves.toBe('existing')
  })

  it('retries a hung or reset read of the existing pod', async () => {
    const create = jest
      .fn()
      .mockRejectedValueOnce(reset)
      .mockRejectedValue(apiError(409))
    const read = jest
      .fn()
      .mockReturnValueOnce(new Promise(() => {}))
      .mockRejectedValueOnce(reset)
      .mockResolvedValue('existing')
    await expect(createWithRetry(create, read, fast)).resolves.toBe('existing')
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('does not retry a 4xx and does not read on a first-attempt 409', async () => {
    for (const code of [403, 409]) {
      const create = jest.fn().mockRejectedValue(apiError(code))
      await expect(createWithRetry(create, jest.fn(), fast)).rejects.toThrow(
        '(attempt 1 of 3)'
      )
      expect(create).toHaveBeenCalledTimes(1)
    }
  })

  it('retries 5xx and gives up after the last attempt', async () => {
    const create = jest.fn().mockRejectedValue(apiError(503))
    await expect(createWithRetry(create, jest.fn(), fast)).rejects.toThrow(
      '(attempt 3 of 3)'
    )
    expect(create).toHaveBeenCalledTimes(3)
  })
})
