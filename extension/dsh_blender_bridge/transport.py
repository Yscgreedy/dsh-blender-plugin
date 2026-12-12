"""Minimal RFC 6455 WebSocket client for the add-on -> DSH Gateway channel.

3.1 reversed the control channel: the DSH Gateway listens and the add-on dials
ws://127.0.0.1:<gatewayPort>/addon, so this module implements only the client
half of RFC 6455. Standard library only - this file must stay importable
without bpy so the transport unit tests run outside Blender.

Wire contract owned by the Gateway (protocol 12):
  * one JSON document per text message,
  * client -> server frames are masked, server -> client frames are not,
  * ping/pong and close are handled here, never by the command dispatcher.
"""

from __future__ import annotations

import base64
import hashlib
import os
import socket
import struct
import threading
from typing import NamedTuple

try:  # package import: generated single source (config/gateway.json)
    from .gateway_schema import ADDON_WS_PATH as DEFAULT_WS_PATH
    from .gateway_schema import MAX_MESSAGE_BYTES as MAX_MESSAGE_SIZE
except ImportError:  # loaded standalone by the no-bpy transport test
    MAX_MESSAGE_SIZE = 16 * 1024 * 1024
    DEFAULT_WS_PATH = "/addon"

WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
WEBSOCKET_VERSION = 13
MAX_HANDSHAKE_BYTES = 64 * 1024
MAX_FRAME_HEADER_BYTES = 14
#: Read-cursor distance before the receive bytearray is compacted (#74).
_BUFFER_COMPACT_BYTES = 64 * 1024

OP_CONTINUATION = 0x0
OP_TEXT = 0x1
OP_BINARY = 0x2
OP_CLOSE = 0x8
OP_PING = 0x9
OP_PONG = 0xA

_KNOWN_OPCODES = frozenset({OP_CONTINUATION, OP_TEXT, OP_BINARY, OP_CLOSE, OP_PING, OP_PONG})
_CONTROL_OPCODES = frozenset({OP_CLOSE, OP_PING, OP_PONG})
_CLOSE_NORMAL = 1000


class WebSocketError(Exception):
    """Protocol or transport failure; the caller decides whether to retry."""


class IncompleteFrame(WebSocketError):
    """The buffered bytes do not hold a whole frame yet (not a failure)."""


class Frame(NamedTuple):
    fin: bool
    opcode: int
    payload: bytes
    masked: bool


def expected_accept(key: str) -> str:
    """Sec-WebSocket-Accept value the Gateway must echo for this client key."""
    digest = hashlib.sha1((key + WS_GUID).encode("ascii")).digest()
    return base64.b64encode(digest).decode("ascii")


def _xor_mask(payload: bytes, mask_key: bytes) -> bytes:
    """XOR a payload with the repeating 4-byte mask key (#74).

    RFC 6455 masking is a trivial XOR, but the old per-byte comprehension made it
    the dominant cost of a frame (a 4 MiB payload spent hundreds of milliseconds
    in Python bytecode). Repeating the key to the payload length and XOR-ing the
    two as big-endian integers moves the whole operation into C: ~19x faster with
    zero dependencies, and XOR is its own inverse so unmasking is the same call.
    """
    size = len(payload)
    if size == 0:
        return b""
    if not mask_key:
        raise WebSocketError("cannot mask a payload without a mask key")
    repeated = (mask_key * ((size + 3) // 4))[:size]
    mixed = int.from_bytes(payload, "big") ^ int.from_bytes(repeated, "big")
    return mixed.to_bytes(size, "big")


def encode_frame(opcode: int, payload: bytes = b"", *, mask: bool = True, fin: bool = True) -> bytes:
    """Encode one RFC 6455 frame; client frames are masked by default."""
    payload = bytes(payload)
    if opcode not in _KNOWN_OPCODES:
        raise WebSocketError("cannot encode frame with unsupported opcode 0x%X" % opcode)
    if opcode in _CONTROL_OPCODES:
        if not fin:
            raise WebSocketError("control frames cannot be fragmented")
        if len(payload) > 125:
            raise WebSocketError("control frame payload must stay under 126 bytes")
    if len(payload) > MAX_MESSAGE_SIZE:
        raise WebSocketError("frame payload exceeds the 16MB limit")

    first = (0x80 if fin else 0x00) | opcode
    mask_bit = 0x80 if mask else 0x00
    length = len(payload)
    if length < 126:
        header = struct.pack("!BB", first, mask_bit | length)
    elif length <= 0xFFFF:
        header = struct.pack("!BBH", first, mask_bit | 126, length)
    else:
        header = struct.pack("!BBQ", first, mask_bit | 127, length)

    if not mask:
        return header + payload
    mask_key = os.urandom(4)
    return header + mask_key + _xor_mask(payload, mask_key)


def decode_frame(data: "bytes | bytearray | memoryview") -> "tuple[Frame, int]":
    """Decode one frame at the start of *data*.

    Returns (frame, consumed_bytes). Raises IncompleteFrame while the buffer is
    shorter than the frame, and WebSocketError on a protocol violation.

    #74: the header is inspected through a memoryview and the payload is copied
    exactly once, when the frame is actually complete. The old `bytes(data)`
    copied the whole receive buffer on every incomplete check, so a 16 MB frame
    arriving in 64 KiB reads was re-copied ~256 times before it could be parsed.
    """
    view = data if isinstance(data, memoryview) else memoryview(data)
    if len(view) < 2:
        raise IncompleteFrame("need at least 2 header bytes")

    first, second = view[0], view[1]
    fin = bool(first & 0x80)
    if first & 0x70:
        raise WebSocketError("reserved bits must be zero")
    opcode = first & 0x0F
    if opcode not in _KNOWN_OPCODES:
        raise WebSocketError("unsupported opcode 0x%X" % opcode)
    masked = bool(second & 0x80)
    length = second & 0x7F
    offset = 2

    if length == 126:
        if len(view) < 4:
            raise IncompleteFrame("need the 16-bit extended length")
        length = struct.unpack("!H", view[2:4])[0]
        offset = 4
    elif length == 127:
        if len(view) < 10:
            raise IncompleteFrame("need the 64-bit extended length")
        length = struct.unpack("!Q", view[2:10])[0]
        offset = 10
        if length & 0x8000000000000000:
            raise WebSocketError("64-bit payload length must not use the high bit")

    if opcode in _CONTROL_OPCODES:
        if not fin:
            raise WebSocketError("control frames cannot be fragmented")
        if length > 125:
            raise WebSocketError("control frame payload must stay under 126 bytes")
    if length > MAX_MESSAGE_SIZE:
        raise WebSocketError("frame payload exceeds the 16MB limit")

    mask_key = b""
    if masked:
        if len(view) < offset + 4:
            raise IncompleteFrame("need the 4-byte mask key")
        mask_key = bytes(view[offset:offset + 4])
        offset += 4
    if len(view) < offset + length:
        raise IncompleteFrame("need %d payload bytes" % length)

    # The one materialization: everything before this point was header bytes.
    payload = bytes(view[offset:offset + length])
    if masked:
        payload = _xor_mask(payload, mask_key)
    return Frame(fin=fin, opcode=opcode, payload=payload, masked=masked), offset + length


class WebSocketClient:
    """Blocking WebSocket client used by the single Gateway connection thread."""

    def __init__(self, host: str, port: int, path: str = DEFAULT_WS_PATH,
                 max_message_size: int = MAX_MESSAGE_SIZE):
        self.host = host
        self.port = int(port)
        self.path = path or DEFAULT_WS_PATH
        self.max_message_size = int(max_message_size)
        self._sock = None
        # #74: a bytearray plus a read cursor. The old immutable `buffer += chunk`
        # in _recv_frame() re-copied the whole backlog on every read (O(N^2)).
        self._buffer = bytearray()
        self._offset = 0
        self._send_lock = threading.Lock()
        self._close_sent = False
        self._closed = True

    @property
    def connected(self) -> bool:
        return self._sock is not None and not self._closed

    # -- connection lifecycle ------------------------------------------------
    def connect(self, timeout: float = 5.0) -> "WebSocketClient":
        """Open the TCP connection and complete the HTTP Upgrade handshake."""
        sock = socket.create_connection((self.host, self.port), timeout=timeout)
        try:
            sock.settimeout(timeout)
            key = base64.b64encode(os.urandom(16)).decode("ascii")
            request = (
                "GET %s HTTP/1.1\r\n"
                "Host: %s:%d\r\n"
                "Upgrade: websocket\r\n"
                "Connection: Upgrade\r\n"
                "Sec-WebSocket-Key: %s\r\n"
                "Sec-WebSocket-Version: %d\r\n"
                "\r\n"
            ) % (self.path, self.host, self.port, key, WEBSOCKET_VERSION)
            sock.sendall(request.encode("ascii"))

            response = b""
            while b"\r\n\r\n" not in response:
                chunk = sock.recv(4096)
                if not chunk:
                    raise WebSocketError("Gateway closed the connection during the WebSocket upgrade")
                response += chunk
                if len(response) > MAX_HANDSHAKE_BYTES:
                    raise WebSocketError("Gateway handshake response exceeded 64KB")
            head, _, rest = response.partition(b"\r\n\r\n")
            lines = head.decode("latin-1").split("\r\n")
            self._check_handshake(lines, key)

            self._sock = sock
            self._buffer = bytearray(rest)
            self._offset = 0
            self._closed = False
            self._close_sent = False
            return self
        except BaseException:
            try:
                sock.close()
            except OSError:
                pass
            raise

    @staticmethod
    def _check_handshake(lines: "list[str]", key: str) -> None:
        status = lines[0].split(" ", 2) if lines else []
        if len(status) < 2 or status[1] != "101":
            raise WebSocketError("Gateway rejected the WebSocket upgrade: %s" % (lines[0] if lines else "no status line"))
        headers = {}
        for line in lines[1:]:
            name, separator, value = line.partition(":")
            if separator:
                headers[name.strip().lower()] = value.strip()
        if headers.get("upgrade", "").lower() != "websocket":
            raise WebSocketError("Gateway handshake is missing 'Upgrade: websocket'")
        if "upgrade" not in headers.get("connection", "").lower():
            raise WebSocketError("Gateway handshake is missing 'Connection: Upgrade'")
        if headers.get("sec-websocket-accept") != expected_accept(key):
            raise WebSocketError("Gateway sent an invalid Sec-WebSocket-Accept")

    def close(self) -> None:
        """Send a close frame when possible, then release the socket."""
        if self._sock is not None and not self._close_sent:
            self._close_sent = True
            try:
                self._send_frame(OP_CLOSE, struct.pack("!H", _CLOSE_NORMAL))
            except WebSocketError:
                pass
        self._abort()

    def _abort(self) -> None:
        # #99: detach the socket and reset the receive state atomically, so a
        # concurrent send/recv either sees a live socket or a cleanly closed
        # client - never a half-cleared one. The shutdown/close syscalls run
        # outside the lock because they may block.
        with self._send_lock:
            sock, self._sock = self._sock, None
            self._closed = True
            self._buffer = bytearray()
            self._offset = 0
        if sock is None:
            return
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        try:
            sock.close()
        except OSError:
            pass

    def __enter__(self) -> "WebSocketClient":
        return self

    def __exit__(self, *_exc) -> None:
        self.close()

    # -- sending -------------------------------------------------------------
    def send_text(self, text: str) -> None:
        if not isinstance(text, str):
            raise TypeError("send_text expects a str")
        payload = text.encode("utf-8")
        if len(payload) > self.max_message_size:
            raise WebSocketError("text message exceeds the 16MB limit")
        self._send_frame(OP_TEXT, payload)

    def ping(self, payload: bytes = b"") -> None:
        self._send_frame(OP_PING, payload)

    def _send_frame(self, opcode: int, payload: bytes) -> None:
        frame = encode_frame(opcode, payload, mask=True)
        failure = None
        # #99: snapshot the socket under the same lock _abort() clears it in, so
        # a concurrent close can never turn this sendall into an AttributeError.
        with self._send_lock:
            sock = self._sock
            if self._closed or sock is None:
                raise WebSocketError("WebSocket connection is closed")
            try:
                sock.sendall(frame)
            except OSError as exc:
                failure = exc
        if failure is not None:
            # Drop the lock before _abort(): it takes the same lock.
            self._abort()
            raise WebSocketError("failed to send a WebSocket frame: %s" % failure) from failure

    # -- receiving -----------------------------------------------------------
    def recv_text(self, timeout: "float | None" = None) -> "str | None":
        """Return the next text message, or None when the Gateway closed cleanly.

        Raises TimeoutError when no finished message arrived within *timeout*,
        and WebSocketError on a protocol violation or a broken connection.
        """
        sock = self._sock
        if self._closed or sock is None:
            raise WebSocketError("WebSocket connection is closed")
        try:
            sock.settimeout(None if timeout is None else float(timeout))
        except OSError as exc:
            self._abort()
            raise WebSocketError(
                "Gateway connection failed while configuring timeout: %s" % exc
            ) from exc
        try:
            return self._recv_text_message()
        except socket.timeout:
            raise TimeoutError(
                "no WebSocket message within %s seconds" % ("the requested timeout" if timeout is None else timeout)
            ) from None

    def _recv_text_message(self) -> "str | None":
        fragments = None
        size = 0
        while True:
            frame = self._recv_frame()
            if frame.opcode == OP_CLOSE:
                self._reply_close()
                self._abort()
                return None
            if frame.opcode == OP_PING:
                self._send_frame(OP_PONG, frame.payload)
                continue
            if frame.opcode == OP_PONG:
                continue
            if frame.opcode == OP_BINARY:
                raise WebSocketError("Gateway sent a binary frame; only text frames are supported")
            if frame.opcode == OP_TEXT:
                if fragments is not None:
                    raise WebSocketError("Gateway started a new message before finishing the fragmented one")
                fragments = []
            elif fragments is None:
                raise WebSocketError("Gateway sent a continuation frame with no message to continue")
            fragments.append(frame.payload)
            size += len(frame.payload)
            if size > self.max_message_size:
                raise WebSocketError("WebSocket message exceeds the 16MB limit")
            if frame.fin:
                payload = b"".join(fragments)
                try:
                    return payload.decode("utf-8")
                except UnicodeDecodeError as exc:
                    raise WebSocketError("Gateway sent invalid UTF-8 in a text frame") from exc

    def _recv_frame(self) -> Frame:
        while True:
            view = self._pending_view()
            try:
                frame, consumed = decode_frame(view)
            except IncompleteFrame:
                # An exported memoryview (also kept alive by this traceback) blocks
                # growing the bytearray, so drop it before the next read.
                view.release()
                self._read_more()
                continue
            view.release()
            self._consume(consumed)
            if frame.masked:
                raise WebSocketError("Gateway sent a masked frame (servers must not mask)")
            return frame

    def _pending_view(self) -> memoryview:
        """The unread bytes as a view (no copy of the backlog per attempt)."""
        view = memoryview(self._buffer)
        return view if self._offset == 0 else view[self._offset:]

    def _consume(self, consumed: int) -> None:
        """Advance the read cursor, compacting once the window is worth reclaiming."""
        self._offset += consumed
        if self._offset >= len(self._buffer):
            self._buffer.clear()
            self._offset = 0
        elif self._offset >= _BUFFER_COMPACT_BYTES and self._offset * 2 >= len(self._buffer):
            del self._buffer[:self._offset]
            self._offset = 0

    def _read_more(self) -> None:
        sock = self._sock
        if self._closed or sock is None:
            raise WebSocketError("WebSocket connection is closed")
        try:
            chunk = sock.recv(65536)
        except socket.timeout:
            raise
        except OSError as exc:
            self._abort()
            raise WebSocketError("Gateway connection failed while reading: %s" % exc) from exc
        if not chunk:
            self._abort()
            raise WebSocketError("Gateway closed the connection")
        self._buffer += chunk
        if len(self._buffer) - self._offset > self.max_message_size + MAX_FRAME_HEADER_BYTES:
            self._abort()
            raise WebSocketError("WebSocket receive buffer exceeded the 16MB limit")

    def _reply_close(self) -> None:
        if self._close_sent:
            return
        self._close_sent = True
        try:
            self._send_frame(OP_CLOSE, struct.pack("!H", _CLOSE_NORMAL))
        except WebSocketError:
            pass
