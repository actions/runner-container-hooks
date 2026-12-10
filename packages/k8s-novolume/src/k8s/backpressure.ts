import { Writable } from 'stream'

export interface PausableSocket {
  readonly isPaused: boolean
  pause(): void
  resume(): void
}

/**
 * A Writable to hand the exec call as its stdout. The Kubernetes client writes each WebSocket
 * message to stdout without looking at write()'s return value, so a destination slower than the
 * network (tar-fs writing a workspace to disk) would otherwise hold everything still to be
 * written in memory. This pauses the socket while `target` is full and resumes it once `target`
 * drains, so the kernel's receive window holds the rest instead.
 */
export function pausingWriter(
  target: Writable,
  socket: () => PausableSocket | undefined
): Writable {
  return new Writable({
    write(chunk: Buffer, _encoding, callback) {
      const ws = socket()
      if (!target.write(chunk) && ws && !ws.isPaused) {
        ws.pause()
        target.once('drain', () => ws.resume())
      }
      callback()
    },
    final(callback) {
      target.end()
      callback()
    }
  })
}
