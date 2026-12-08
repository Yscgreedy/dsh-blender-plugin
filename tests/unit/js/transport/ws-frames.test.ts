import { describe, expect, it } from 'vitest'
import {
  acceptKey,
  closePayload,
  encodeClose,
  encodeFrame,
  encodeText,
  FrameBuffer,
  OP_CLOSE,
  OP_CONTINUATION,
  OP_PING,
  OP_TEXT,
  parseFrames,
} from '../../../../runtime/transport/ws.js'

describe('minimal WebSocket frame codec', () => {
  it('computes the RFC 6455 accept key', () => {
    expect(acceptKey('dGhlIHNhbXBsZSBub25jZQ==')).toBe('s3pPLMBiTxaQ9kYGzzhZRbK+xOo=')
  })

  it('round-trips a masked text frame', () => {
    const wire = encodeText('hello 世界', { mask: true })
    const parsed = parseFrames(wire, { requireMask: true })
    expect(parsed.error).toBeUndefined()
    expect(parsed.rest.length).toBe(0)
    expect(parsed.frames).toHaveLength(1)
    expect(parsed.frames[0].opcode).toBe(OP_TEXT)
    expect(parsed.frames[0].payload.toString('utf8')).toBe('hello 世界')
  })

  it('round-trips 126 and 65536 byte payloads', () => {
    for (const size of [126, 65536]) {
      const payload = Buffer.alloc(size, 7)
      const parsed = parseFrames(encodeFrame(2, payload, { mask: true }), { requireMask: true })
      expect(parsed.error).toBeUndefined()
      expect(parsed.frames[0].payload.length).toBe(size)
    }
  })

  it('buffers a partial frame byte by byte', () => {
    const wire = encodeText('partial', { mask: true })
    let buf: Buffer = Buffer.alloc(0)
    let frames = 0
    for (const byte of wire) {
      buf = Buffer.concat([buf, Buffer.from([byte])])
      const parsed = parseFrames(buf, { requireMask: true })
      expect(parsed.error).toBeUndefined()
      frames += parsed.frames.length
      buf = parsed.rest
    }
    expect(frames).toBe(1)
    expect(buf.length).toBe(0)
  })

  it('rejects unmasked client frames and masked server frames', () => {
    expect(parseFrames(encodeText('x'), { requireMask: true }).error).toMatch(/not masked/)
    expect(parseFrames(encodeText('x', { mask: true }), { requireMask: false }).error).toMatch(
      /is masked/,
    )
  })

  it('parses ping/close control frames and close payload', () => {
    const ping = encodeFrame(OP_PING, Buffer.from('p'), { mask: true })
    const close = encodeClose(1001, 'bye', { mask: true })
    const parsed = parseFrames(Buffer.concat([ping, close]), { requireMask: true })
    expect(parsed.frames.map((f) => f.opcode)).toEqual([OP_PING, OP_CLOSE])
    expect(closePayload(parsed.frames[1].payload)).toEqual({ code: 1001, reason: 'bye' })
  })

  it('rejects oversized messages without throwing', () => {
    const parsed = parseFrames(encodeFrame(OP_TEXT, Buffer.alloc(64), { mask: true }), {
      requireMask: true,
      maxMessageBytes: 32,
    })
    expect(parsed.error).toMatch(/too large/)
  })

  it('rejects fragmented control frames', () => {
    const wire = encodeFrame(OP_PING, Buffer.alloc(0), { mask: true, fin: false })
    expect(parseFrames(wire, { requireMask: true }).error).toMatch(/fragmented control/)
  })
})

// Issue #74: a 16 MB frame arrives as hundreds of TCP chunks. The old path ran
// Buffer.concat on every chunk (O(N²) copying) and then handed parseFrames a
// buffer that was re-copied once more. The frame buffer keeps the chunks and
// concatenates once, when a whole frame is actually buffered.
describe('websocket chunked frame buffering (issue #74)', () => {
  const CHUNK = 64 * 1024

  it('keeps chunks until one whole frame is buffered, then concatenates once', () => {
    const payload = Buffer.alloc(8 * 1024 * 1024, 0x5a)
    const wire = encodeFrame(OP_TEXT, payload, { mask: true })
    const buf = new FrameBuffer({ requireMask: true })
    let chunkCount = 0
    let frames = 0
    for (let offset = 0; offset < wire.length; offset += CHUNK) {
      const chunk = wire.subarray(offset, Math.min(offset + CHUNK, wire.length))
      chunkCount += 1
      const batch = buf.push(chunk)
      expect(batch.error).toBeUndefined()
      frames += batch.frames.length
      if (offset + CHUNK < wire.length) {
        // Incomplete frame: nothing parsed yet and every chunk is still held as a
        // chunk, not re-copied into one growing buffer.
        expect(batch.frames).toHaveLength(0)
        expect(buf.pendingChunks).toBe(chunkCount)
        expect(buf.bufferedBytes).toBe(Math.min(offset + CHUNK, wire.length))
      }
    }
    expect(chunkCount).toBeGreaterThan(100)
    expect(frames).toBe(1)
    expect(buf.pendingChunks).toBe(0)
    expect(buf.bufferedBytes).toBe(0)
  })

  it('parses back-to-back frames and fragmented messages in one chunk', () => {
    const first = encodeText('one', { mask: true })
    const second = encodeFrame(OP_TEXT, Buffer.from('two'), { mask: true, fin: false })
    const third = encodeFrame(OP_CONTINUATION, Buffer.from('three'), { mask: true })
    const batch = new FrameBuffer({ requireMask: true }).push(Buffer.concat([first, second, third]))
    expect(batch.error).toBeUndefined()
    expect(batch.frames.map((f) => [f.opcode, f.fin])).toEqual([
      [OP_TEXT, true],
      [OP_TEXT, false],
      [OP_CONTINUATION, true],
    ])
    expect(Buffer.concat(batch.frames.map((f) => f.payload)).toString('utf8')).toBe('onetwothree')
  })

  it('rejects an oversized frame from its header before the payload arrives', () => {
    const buf = new FrameBuffer({ requireMask: true, maxMessageBytes: 1024 })
    const header = encodeFrame(OP_TEXT, Buffer.alloc(0), { mask: true }).subarray(0, 2)
    // Rewrite the length field to 2 MB and send only the 14 header bytes.
    const big = Buffer.alloc(14)
    header.copy(big, 0)
    big[1] = 0x80 | 127
    big.writeBigUInt64BE(BigInt(2 * 1024 * 1024), 2)
    const batch = buf.push(big)
    expect(batch.error).toMatch(/too large/)
    expect(buf.bufferedBytes).toBe(0)
  })

  it('rejects a protocol violation from a short header', () => {
    const batch = new FrameBuffer({ requireMask: true }).push(Buffer.from([0x81, 0x01]))
    expect(batch.error).toMatch(/not masked/)
  })

  it('detaches a small leftover tail instead of pinning the whole ArrayBuffer', () => {
    const wire = encodeText('pinned', { mask: true })
    // A big TCP read whose only unparsed bytes are the three-byte tail of the next
    // header: a subarray would keep the whole 1 MB ArrayBuffer alive.
    const big = Buffer.alloc(1024 * 1024)
    wire.copy(big, 0)
    const parsed = parseFrames(big.subarray(0, wire.length + 3), { requireMask: true })
    expect(parsed.frames).toHaveLength(1)
    expect(parsed.rest.length).toBe(3)
    // Detached: a fresh small buffer, not a window into the 1 MB read.
    expect(parsed.rest.buffer).not.toBe(big.buffer)
    expect(parsed.rest.buffer.byteLength).toBeLessThan(256 * 1024)
    // Fully consumed: an empty tail, with no ArrayBuffer behind it.
    const empty = parseFrames(wire, { requireMask: true })
    expect(empty.rest.length).toBe(0)
    expect(empty.rest.buffer.byteLength).toBe(0)
  })
})
