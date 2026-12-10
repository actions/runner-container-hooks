import { Writable } from 'stream'
import { finished } from 'stream/promises'
import { pausingWriter } from '../src/k8s/backpressure'
import type { PausableSocket } from '../src/k8s/backpressure'

function socketDouble(): {
  isPaused: boolean
  pause: jest.Mock
  resume: jest.Mock
} {
  const socket = {
    isPaused: false,
    pause: jest.fn(() => {
      socket.isPaused = true
    }),
    resume: jest.fn(() => {
      socket.isPaused = false
    })
  }
  return socket
}

// A destination slower than the stream feeding it, as tar-fs writing to disk is.
function slowSink(received: Buffer[]): Writable {
  return new Writable({
    highWaterMark: 16,
    write(chunk: Buffer, _encoding, callback) {
      received.push(chunk)
      setTimeout(callback, 2)
    }
  })
}

// The socket's messages as the Kubernetes client writes them: each one without looking at
// write()'s return value, and none while the socket is paused.
async function deliver(
  writer: Writable,
  socket: PausableSocket,
  chunks: Buffer[]
): Promise<void> {
  let next = 0
  // the end of the stream is a message too: it comes once the socket reads again
  while (next <= chunks.length) {
    if (socket.isPaused) {
      await new Promise(resolve => setTimeout(resolve, 1))
      continue
    }
    if (next === chunks.length) break
    writer.write(chunks[next++])
  }
  writer.end()
}

describe('pausingWriter', () => {
  it('pauses the socket while the destination is full and resumes it once it drains', async () => {
    const received: Buffer[] = []
    const target = slowSink(received)
    const socket = socketDouble()
    const writer = pausingWriter(target, () => socket)

    const chunks = Array.from({ length: 20 }, (_, i) => Buffer.alloc(8, i))
    await deliver(writer, socket, chunks)
    await finished(target)

    expect(socket.pause).toHaveBeenCalled()
    expect(socket.resume).toHaveBeenCalledTimes(socket.pause.mock.calls.length)
    expect(socket.isPaused).toBe(false)
    expect(Buffer.concat(received)).toEqual(Buffer.concat(chunks))
  })

  it('leaves the socket alone while the destination keeps up', async () => {
    const received: Buffer[] = []
    const target = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        received.push(chunk)
        callback()
      }
    })
    const socket = socketDouble()
    const writer = pausingWriter(target, () => socket)

    writer.write(Buffer.from('small'))
    writer.end()
    await finished(target)

    expect(socket.pause).not.toHaveBeenCalled()
    expect(Buffer.concat(received).toString()).toBe('small')
  })

  it('passes data on before the socket is known', async () => {
    const received: Buffer[] = []
    const target = slowSink(received)
    const writer = pausingWriter(target, () => undefined)

    for (let i = 0; i < 5; i++) writer.write(Buffer.alloc(8, i))
    writer.end()
    await finished(target)

    expect(Buffer.concat(received).length).toBe(40)
  })
})
