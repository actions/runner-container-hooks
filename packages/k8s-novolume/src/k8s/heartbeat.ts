import * as core from '@actions/core'

export interface HeartbeatWebSocket {
  readyState: number
  readonly isPaused?: boolean
  ping(): void
  close(): void
  on(event: string, listener: (...args: any[]) => void): this
  once(event: string, listener: (...args: any[]) => void): this
}

export function parsePositiveMsEnv(
  value: string | undefined,
  fallback: number
): number {
  const parsed = Number.parseInt(value ?? '', 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

export class WebSocketHeartbeat {
  private active = false
  private pingInterval: ReturnType<typeof setInterval> | null = null
  private pongTimeout: ReturnType<typeof setTimeout> | null = null
  private lastHeartbeatLog = 0
  private static readonly LOG_INTERVAL_MS = 2 * 60 * 1000

  constructor(
    private readonly pingPeriodMs: number,
    private readonly pongDeadlineMs: number
  ) {}

  private shouldLog(): boolean {
    const now = Date.now()
    if (now - this.lastHeartbeatLog >= WebSocketHeartbeat.LOG_INTERVAL_MS) {
      this.lastHeartbeatLog = now
      return true
    }
    return false
  }

  stop(): void {
    this.active = false
    if (this.shouldLog()) {
      core.debug('[Heartbeat] stopping heartbeat')
    }
    if (this.pingInterval) {
      clearInterval(this.pingInterval)
      this.pingInterval = null
    }
    if (this.pongTimeout) {
      clearTimeout(this.pongTimeout)
      this.pongTimeout = null
    }
  }

  start(ws: HeartbeatWebSocket, reject: (err: Error) => void): void {
    this.active = true
    core.debug(
      `[Heartbeat] Starting with period=${this.pingPeriodMs}ms, deadline=${this.pongDeadlineMs}ms`
    )
    this.lastHeartbeatLog = Date.now()

    const resetPongTimeout = (): void => {
      if (this.pongTimeout) {
        clearTimeout(this.pongTimeout)
        this.pongTimeout = null
      }
      this.pongTimeout = setTimeout(() => {
        if (!this.active) {
          return
        }
        // the deadline can be shorter than the ping period: re-check it here
        if (ws.isPaused) {
          resetPongTimeout()
          return
        }
        core.warning(
          `[Heartbeat] No pong received in ${this.pongDeadlineMs}ms, closing stale connection`
        )
        this.stop()
        try {
          ws.close()
        } catch {
          // ignore errors closing an already-closing socket
        }
        reject(
          new Error(
            `WebSocket heartbeat timeout: no pong within ${this.pongDeadlineMs}ms`
          )
        )
      }, this.pongDeadlineMs)
    }

    // Arm the deadline only after the first ping is sent, not immediately on
    // start, so a slow CONNECTING socket cannot time out before any exchange.
    let deadlineArmed = false

    ws.on('pong', () => {
      if (!this.active) {
        return
      }
      if (this.shouldLog()) {
        core.debug('[Heartbeat] Pong received')
      }
      if (deadlineArmed) {
        resetPongTimeout()
      }
    })

    ws.on('error', (err: Error) => {
      core.error(`[Heartbeat] WebSocket error: ${err.message}`)
      this.stop()
    })

    ws.on('close', () => {
      core.debug('[Heartbeat] WebSocket closed, stopping heartbeat')
      this.stop()
    })

    // WebSocket readyState: 0 = CONNECTING, 1 = OPEN, 2 = CLOSING, 3 = CLOSED
    this.pingInterval = setInterval(() => {
      if (!this.active) {
        return
      }
      if (ws.readyState === 0) {
        // Still connecting — skip this tick but keep the interval alive
        return
      }
      if (ws.readyState === 1) {
        try {
          ws.ping()
          // a paused socket reads no pongs: hold the deadline off until it reads again
          if (!deadlineArmed || ws.isPaused) {
            deadlineArmed = true
            resetPongTimeout()
          }
          if (this.shouldLog()) {
            core.debug('[Heartbeat] Ping sent')
          }
        } catch (err) {
          core.error(`[Heartbeat] Ping failed: ${err}`)
          this.stop()
        }
      } else {
        // CLOSING (2) or CLOSED (3)
        if (this.shouldLog()) {
          core.debug(
            `[Heartbeat] WebSocket closing/closed (readyState=${ws.readyState}), stopping heartbeat`
          )
        }
        this.stop()
      }
    }, this.pingPeriodMs)
  }
}
