import { EventEmitter } from 'events'
import { Writable } from 'stream'
import { pausingWriter } from '../src/k8s/backpressure'
import { parsePositiveMsEnv, WebSocketHeartbeat } from '../src/k8s/heartbeat'
import type { HeartbeatWebSocket } from '../src/k8s/heartbeat'

jest.mock('@actions/core', () => ({
  debug: jest.fn(),
  warning: jest.fn(),
  error: jest.fn(),
  info: jest.fn()
}))

// Minimal WebSocket test double backed by EventEmitter
class MockWebSocket extends EventEmitter implements HeartbeatWebSocket {
  readyState: number
  isPaused = false
  ping = jest.fn()
  close = jest.fn()
  pause = jest.fn(() => {
    this.isPaused = true
  })
  resume = jest.fn(() => {
    this.isPaused = false
  })

  constructor(readyState = 1) {
    super()
    this.readyState = readyState
  }
}

describe('parsePositiveMsEnv', () => {
  it('returns the fallback for undefined input', () => {
    expect(parsePositiveMsEnv(undefined, 5000)).toBe(5000)
  })

  it('returns the fallback for an empty string', () => {
    expect(parsePositiveMsEnv('', 5000)).toBe(5000)
  })

  it('returns the fallback for non-numeric input', () => {
    expect(parsePositiveMsEnv('abc', 5000)).toBe(5000)
  })

  it('returns the fallback for zero', () => {
    expect(parsePositiveMsEnv('0', 5000)).toBe(5000)
  })

  it('returns the fallback for negative values', () => {
    expect(parsePositiveMsEnv('-100', 5000)).toBe(5000)
  })

  it('returns the fallback for NaN', () => {
    expect(parsePositiveMsEnv('NaN', 5000)).toBe(5000)
  })

  it('parses a valid positive integer', () => {
    expect(parsePositiveMsEnv('3000', 5000)).toBe(3000)
  })

  it.each(['5s', '1e3', '0x10'])('uses the fallback for %s', input => {
    expect(parsePositiveMsEnv(input, 5000)).toBe(5000)
  })

  it('caps explicit and default delays at the Node.js timer limit', () => {
    const maxDelay = 2_147_483_647
    expect(parsePositiveMsEnv('2147483647', 5000)).toBe(maxDelay)
    expect(parsePositiveMsEnv('99999999999', 5000)).toBe(maxDelay)
    expect(parsePositiveMsEnv(undefined, maxDelay * 12 + 1000)).toBe(maxDelay)
  })

  it('ignores fractional parts (parseInt semantics)', () => {
    expect(parsePositiveMsEnv('1500.9', 5000)).toBe(1500)
  })
})

describe('WebSocketHeartbeat', () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  describe('CONNECTING state (readyState === 0)', () => {
    it('skips ping while connecting but keeps the interval running', () => {
      const ws = new MockWebSocket(0) // CONNECTING
      const reject = jest.fn()
      const hb = new WebSocketHeartbeat(100, 10000)

      hb.start(ws, reject)

      jest.advanceTimersByTime(500) // fire interval several times

      expect(ws.ping).not.toHaveBeenCalled()
      expect(reject).not.toHaveBeenCalled()

      hb.stop()
    })

    it('starts sending pings once the socket transitions to OPEN', () => {
      const ws = new MockWebSocket(0)
      const reject = jest.fn()
      const hb = new WebSocketHeartbeat(100, 10000)

      hb.start(ws, reject)

      jest.advanceTimersByTime(100) // one interval tick while CONNECTING
      expect(ws.ping).not.toHaveBeenCalled()

      ws.readyState = 1 // now OPEN
      jest.advanceTimersByTime(100) // exactly one more tick

      expect(ws.ping).toHaveBeenCalledTimes(1)

      hb.stop()
    })
  })

  describe('pong timeout', () => {
    it('closes the socket and rejects the promise when no pong is received after first ping', () => {
      const ws = new MockWebSocket(1)
      const reject = jest.fn()
      // pingPeriodMs=100, pongDeadlineMs=200
      // t=100: first ping sent → deadline armed, fires at t=300
      const hb = new WebSocketHeartbeat(100, 200)

      hb.start(ws, reject)

      jest.advanceTimersByTime(350) // past first ping + deadline

      expect(ws.close).toHaveBeenCalledTimes(1)
      expect(reject).toHaveBeenCalledTimes(1)
      expect(reject.mock.calls[0][0]).toBeInstanceOf(Error)
      expect(reject.mock.calls[0][0].message).toMatch(/heartbeat timeout/)
    })

    it('does not reject while the socket is still CONNECTING, even past pongDeadlineMs', () => {
      const ws = new MockWebSocket(0) // CONNECTING — never transitions
      const reject = jest.fn()
      const hb = new WebSocketHeartbeat(100, 200)

      hb.start(ws, reject)

      // Advance well past what the deadline would have been if armed at start
      jest.advanceTimersByTime(1000)

      expect(reject).not.toHaveBeenCalled()

      hb.stop()
    })

    it.each([50, 100])(
      'waits for the next ping after timely pongs with a %d ms deadline',
      deadline => {
        const ws = new MockWebSocket(1)
        const reject = jest.fn()
        const hb = new WebSocketHeartbeat(100, deadline)
        ws.ping.mockImplementation(() => {
          setTimeout(() => ws.emit('pong'), 1)
        })

        hb.start(ws, reject)
        jest.advanceTimersByTime(450)

        expect(ws.ping).toHaveBeenCalledTimes(4)
        expect(reject).not.toHaveBeenCalled()
        expect(ws.close).not.toHaveBeenCalled()

        hb.stop()
      }
    )

    it('starts a new deadline on the next ping after a pong', () => {
      const ws = new MockWebSocket(1)
      const reject = jest.fn()
      // pingPeriodMs=100, pongDeadlineMs=500
      // t=100: first ping → deadline at t=600
      const hb = new WebSocketHeartbeat(100, 500)

      hb.start(ws, reject)

      jest.advanceTimersByTime(400) // t=400, deadline at t=600
      ws.emit('pong') // next ping at t=500 arms a deadline at t=1000

      jest.advanceTimersByTime(400) // t=800, deadline not yet reached

      expect(reject).not.toHaveBeenCalled()

      hb.stop()
    })
  })

  describe('while pausingWriter has the socket paused', () => {
    it('holds the pong deadline until the socket reads again', () => {
      const ws = new MockWebSocket(1)
      const reject = jest.fn()
      const hb = new WebSocketHeartbeat(100, 200)
      let drainTarget: () => void = () => {}
      const target = new Writable({
        highWaterMark: 1,
        write(_chunk, _encoding, callback) {
          drainTarget = callback
        }
      })
      const writer = pausingWriter(target, () => ws)

      hb.start(ws, reject)
      jest.advanceTimersByTime(100) // t=100: first ping arms the deadline
      writer.write(Buffer.from('chunk')) // target full: socket paused, no pong can be read
      expect(ws.isPaused).toBe(true)

      jest.advanceTimersByTime(1000) // t=1100: far past the 200ms deadline
      expect(reject).not.toHaveBeenCalled()

      drainTarget()
      jest.runAllTicks()
      expect(ws.isPaused).toBe(false)

      jest.advanceTimersByTime(300) // reading again, still no pong: a dead socket is caught
      expect(reject).toHaveBeenCalledTimes(1)
      expect(reject.mock.calls[0][0].message).toMatch(/heartbeat timeout/)
    })

    it('holds the deadline when it is shorter than the ping period', () => {
      const ws = new MockWebSocket(1)
      const reject = jest.fn()
      // pingPeriodMs=500, pongDeadlineMs=100
      // t=500: first ping → deadline at t=600, before the next tick at t=1000
      const hb = new WebSocketHeartbeat(500, 100)

      hb.start(ws, reject)
      jest.advanceTimersByTime(550) // t=550: paused just after the ping
      ws.pause()

      jest.advanceTimersByTime(2000) // t=2550: many deadlines and ticks later
      expect(reject).not.toHaveBeenCalled()

      ws.resume()
      jest.advanceTimersByTime(600) // reading again, still no pong
      expect(reject).toHaveBeenCalledTimes(1)
      expect(reject.mock.calls[0][0].message).toMatch(/heartbeat timeout/)
    })
  })

  describe('stop()', () => {
    it('clears all timers so no pings or timeout callbacks fire after stop', () => {
      const ws = new MockWebSocket(1)
      const reject = jest.fn()
      const hb = new WebSocketHeartbeat(100, 500)

      hb.start(ws, reject)

      jest.advanceTimersByTime(50)
      hb.stop()

      const pingCountAtStop = ws.ping.mock.calls.length

      jest.advanceTimersByTime(1000) // well past both intervals

      expect(ws.ping).toHaveBeenCalledTimes(pingCountAtStop)
      expect(reject).not.toHaveBeenCalled()
    })

    it('does not rearm the pong deadline when a pong arrives after stop', () => {
      const ws = new MockWebSocket(1)
      const reject = jest.fn()
      const hb = new WebSocketHeartbeat(100, 200)

      hb.start(ws, reject)
      jest.advanceTimersByTime(100)
      hb.stop()

      ws.emit('pong')
      jest.advanceTimersByTime(500)

      expect(ws.close).not.toHaveBeenCalled()
      expect(reject).not.toHaveBeenCalled()
      expect(jest.getTimerCount()).toBe(0)
    })

    it('stops automatically when the WebSocket emits close', () => {
      const ws = new MockWebSocket(1)
      const reject = jest.fn()
      const hb = new WebSocketHeartbeat(100, 500)

      hb.start(ws, reject)

      ws.emit('close')

      jest.advanceTimersByTime(1000)

      expect(reject).not.toHaveBeenCalled()
    })
  })

  describe('CLOSING/CLOSED state', () => {
    it('stops the heartbeat when readyState is CLOSING (2)', () => {
      const ws = new MockWebSocket(1)
      const reject = jest.fn()
      const hb = new WebSocketHeartbeat(100, 10000)

      hb.start(ws, reject)

      jest.advanceTimersByTime(150) // one successful ping
      expect(ws.ping).toHaveBeenCalledTimes(1)

      ws.readyState = 2 // CLOSING
      jest.advanceTimersByTime(200)

      // ping should not have been called again after transitioning to CLOSING
      expect(ws.ping).toHaveBeenCalledTimes(1)
    })
  })
})
