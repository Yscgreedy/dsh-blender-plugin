"""Unit checks for the add-on WebSocket client (no bpy, no Gateway process).

The module under test is loaded straight from disk: that also proves
transport.py stays importable outside Blender, which the package import path
(__init__ -> protocol -> bpy) would otherwise hide.
"""

from __future__ import annotations

import contextlib
import importlib.util
import json
import socket
import struct
import threading
import time
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[3]
TRANSPORT_PATH = REPO_ROOT / "extension" / "dsh_blender_bridge" / "transport.py"


def _load_transport():
    spec = importlib.util.spec_from_file_location("dshbb_transport_under_test", TRANSPORT_PATH)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


transport = _load_transport()


class _FakeGateway:
    """Minimal server side of RFC 6455, sufficient for client behaviour checks."""

    def __init__(self, status_line="HTTP/1.1 101 Switching Protocols", accept_override=None):
        self.status_line = status_line
        self.accept_override = accept_override
        self.listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.listener.bind(("127.0.0.1", 0))
        self.listener.listen(1)
        self.port = self.listener.getsockname()[1]
        self.client = None
        self.buffer = b""
        self.headers = {}
        self.request_line = ""
        self.error = None

    def accept(self, timeout=3.0):
        try:
            self.listener.settimeout(timeout)
            client, _address = self.listener.accept()
            client.settimeout(timeout)
            self.client = client
            request = b""
            while b"\r\n\r\n" not in request:
                chunk = client.recv(4096)
                if not chunk:
                    raise AssertionError("client closed during the upgrade")
                request += chunk
            head, _, rest = request.partition(b"\r\n\r\n")
            lines = head.decode("latin-1").split("\r\n")
            self.request_line = lines[0]
            for line in lines[1:]:
                name, separator, value = line.partition(":")
                if separator:
                    self.headers[name.strip().lower()] = value.strip()
            key = self.headers["sec-websocket-key"]
            accept = self.accept_override if self.accept_override is not None \
                else transport.expected_accept(key)
            response = (
                "%s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                "Sec-WebSocket-Accept: %s\r\n\r\n" % (self.status_line, accept)
            )
            client.sendall(response.encode("latin-1"))
            self.buffer = rest
        except BaseException as exc:  # surfaced by the tests through .error
            self.error = exc

    def read_frame(self, timeout=3.0):
        self.client.settimeout(timeout)
        while True:
            try:
                frame, consumed = transport.decode_frame(self.buffer)
            except transport.IncompleteFrame:
                chunk = self.client.recv(65536)
                if not chunk:
                    raise ConnectionError("client closed the connection")
                self.buffer += chunk
                continue
            self.buffer = self.buffer[consumed:]
            return frame

    def read_json(self):
        return json.loads(self.read_frame().payload.decode("utf-8"))

    def send(self, opcode, payload=b"", fin=True):
        self.client.sendall(transport.encode_frame(opcode, payload, mask=False, fin=fin))

    def send_text(self, text):
        self.send(transport.OP_TEXT, text.encode("utf-8"))

    def close(self):
        if self.client is not None:
            try:
                self.client.close()
            except OSError:
                pass
            self.client = None
        try:
            self.listener.close()
        except OSError:
            pass


@contextlib.contextmanager
def _connected():
    gateway = _FakeGateway()
    thread = threading.Thread(target=gateway.accept, daemon=True)
    thread.start()
    client = transport.WebSocketClient("127.0.0.1", gateway.port)
    client.connect(timeout=3.0)
    thread.join(timeout=3.0)
    assert not thread.is_alive()
    assert gateway.error is None, gateway.error
    try:
        yield gateway, client
    finally:
        client.close()
        gateway.close()


def test_accept_computation_matches_the_rfc6455_example():
    assert transport.expected_accept("dGhlIHNhbXBsZSBub25jZQ==") == "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="


def test_frame_roundtrip_with_and_without_mask():
    for payload in (b"", b"hello", b"x" * 200, b"y" * 70000):
        for mask in (True, False):
            encoded = transport.encode_frame(transport.OP_TEXT, payload, mask=mask)
            frame, consumed = transport.decode_frame(encoded)
            assert consumed == len(encoded)
            assert frame.fin is True
            assert frame.opcode == transport.OP_TEXT
            assert frame.payload == payload
            assert frame.masked is mask


def test_byte_by_byte_partial_decode():
    payload = "split across reads \u4e2d\u6587".encode("utf-8")
    encoded = transport.encode_frame(transport.OP_TEXT, payload, mask=True)
    buffer = b""
    for index, byte in enumerate(encoded):
        buffer += bytes([byte])
        if index < len(encoded) - 1:
            with pytest.raises(transport.IncompleteFrame):
                transport.decode_frame(buffer)
        else:
            frame, consumed = transport.decode_frame(buffer)
            assert consumed == len(encoded)
            assert frame.payload == payload


def test_connect_sends_the_upgrade_request_and_validates_accept():
    gateway = _FakeGateway()
    thread = threading.Thread(target=gateway.accept, daemon=True)
    thread.start()
    client = transport.WebSocketClient("127.0.0.1", gateway.port)
    try:
        client.connect(timeout=3.0)
        thread.join(timeout=3.0)
        assert gateway.error is None
        assert gateway.request_line == "GET /addon HTTP/1.1"
        assert gateway.headers["upgrade"].lower() == "websocket"
        assert gateway.headers["sec-websocket-version"] == "13"
        assert len(gateway.headers["sec-websocket-key"]) >= 16
        assert client.connected is True
    finally:
        client.close()
        gateway.close()


@pytest.mark.parametrize(
    ("kwargs", "message"),
    [
        ({"status_line": "HTTP/1.1 403 Forbidden"}, "rejected the WebSocket upgrade"),
        ({"accept_override": "not-the-right-hash"}, "invalid Sec-WebSocket-Accept"),
    ],
)
def test_bad_handshake_replies_raise_a_clean_error(kwargs, message):
    gateway = _FakeGateway(**kwargs)
    thread = threading.Thread(target=gateway.accept, daemon=True)
    thread.start()
    client = transport.WebSocketClient("127.0.0.1", gateway.port)
    try:
        with pytest.raises(transport.WebSocketError, match=message):
            client.connect(timeout=3.0)
        assert client.connected is False
    finally:
        thread.join(timeout=3.0)
        gateway.close()


def test_client_text_frames_are_masked_and_server_frames_are_not():
    with _connected() as (gateway, client):
        client.send_text('{"type":"ping"}')
        frame = gateway.read_frame()
        assert frame.masked is True
        assert frame.opcode == transport.OP_TEXT
        assert json.loads(frame.payload.decode("utf-8")) == {"type": "ping"}

        gateway.send_text('{"status":"success"}')
        assert client.recv_text(timeout=2.0) == '{"status":"success"}'


def test_fragmented_text_is_reassembled_and_ping_between_fragments_is_answered():
    with _connected() as (gateway, client):
        gateway.send(transport.OP_TEXT, b'{"type":', fin=False)
        gateway.send(transport.OP_PING, b"keepalive")
        gateway.send(transport.OP_CONTINUATION, b'"ping"}', fin=True)
        # The pong is produced while recv_text walks the incoming frames, so the
        # message must be consumed before the pong can be read off the wire.
        assert client.recv_text(timeout=2.0) == '{"type":"ping"}'
        pong = gateway.read_frame()
        assert pong.opcode == transport.OP_PONG
        assert pong.payload == b"keepalive"
        assert pong.masked is True


def test_pong_frames_are_ignored():
    with _connected() as (gateway, client):
        gateway.send(transport.OP_PONG, b"heartbeat")
        gateway.send_text("done")
        assert client.recv_text(timeout=2.0) == "done"


def test_close_frame_returns_none_and_client_replies_with_close():
    with _connected() as (gateway, client):
        gateway.send(transport.OP_CLOSE, struct.pack("!H", 1000))
        assert client.recv_text(timeout=2.0) is None
        reply = gateway.read_frame()
        assert reply.opcode == transport.OP_CLOSE
        assert client.connected is False


def test_illegal_opcode_and_masked_server_frame_raise():
    with pytest.raises(transport.WebSocketError, match="unsupported opcode"):
        transport.decode_frame(bytes([0x83, 0x00]))

    with _connected() as (gateway, client):
        gateway.client.sendall(bytes([0x83, 0x00]))
        with pytest.raises(transport.WebSocketError, match="unsupported opcode"):
            client.recv_text(timeout=2.0)

    with _connected() as (gateway, client):
        gateway.send(transport.OP_BINARY, b"\x00\x01")
        with pytest.raises(transport.WebSocketError, match="binary frame"):
            client.recv_text(timeout=2.0)

    with _connected() as (gateway, client):
        gateway.client.sendall(transport.encode_frame(transport.OP_TEXT, b"masked", mask=True))
        with pytest.raises(transport.WebSocketError, match="masked frame"):
            client.recv_text(timeout=2.0)


def test_oversized_frame_is_rejected_from_its_header_alone():
    too_big = transport.MAX_MESSAGE_SIZE + 1
    header = struct.pack("!BBQ", 0x81, 0x80 | 127, too_big) + b"\x00\x00\x00\x00"
    with pytest.raises(transport.WebSocketError, match="16MB limit"):
        transport.decode_frame(header)


def test_recv_text_timeout_raises_timeout_error():
    with _connected() as (_gateway, client):
        with pytest.raises(TimeoutError):
            client.recv_text(timeout=0.05)


def test_close_is_idempotent_and_blocks_further_sends():
    with _connected() as (gateway, client):
        client.close()
        client.close()
        assert client.connected is False
        with pytest.raises(transport.WebSocketError, match="closed"):
            client.send_text("after close")
        reply = gateway.read_frame()
        assert reply.opcode == transport.OP_CLOSE


# ---------------------------------------------------------------------------
# Issue #74: framing cost on large payloads (masking + receive buffering).
# ---------------------------------------------------------------------------

MASK_SIZES = (0, 1, 2, 3, 4, 5, 125, 126, 65536, 1_000_000)


def _reference_mask(payload, key):
    return bytes(byte ^ key[index & 3] for index, byte in enumerate(payload))


def test_mask_helper_round_trips_every_boundary_length():
    key = b"\x12\x34\x56\x78"
    for size in MASK_SIZES:
        payload = bytes((index * 37 + 11) & 0xFF for index in range(size))
        masked = transport._xor_mask(payload, key)
        assert len(masked) == size
        assert masked == _reference_mask(payload, key)
        # XOR is its own inverse, so unmasking is the same call.
        assert transport._xor_mask(masked, key) == payload
        assert transport._xor_mask(b"", key) == b""


def test_encode_and_decode_stay_correct_for_every_boundary_length():
    for size in MASK_SIZES:
        payload = bytes((index * 91 + 7) & 0xFF for index in range(size))
        wire = transport.encode_frame(transport.OP_TEXT, payload, mask=True)
        frame, consumed = transport.decode_frame(wire)
        assert consumed == len(wire)
        assert frame.payload == payload
        assert frame.masked is True


def test_masking_is_a_big_int_xor_not_a_per_byte_loop():
    """#74: the byte comprehension made 4 MiB masks cost hundreds of milliseconds."""
    payload = bytes(bytearray(range(256)) * (4 * 1024 * 1024 // 256))
    key = b"\xa5\x5a\x0f\xf0"
    transport._xor_mask(payload[:1024], key)  # warm up both branches
    started = time.perf_counter()
    reference = _reference_mask(payload, key)
    loop_seconds = time.perf_counter() - started
    started = time.perf_counter()
    fast = transport._xor_mask(payload, key)
    fast_seconds = time.perf_counter() - started
    assert fast == reference
    # ~19x measured; 3x is the contract and survives a noisy CI host.
    assert fast_seconds * 3 < loop_seconds, (fast_seconds, loop_seconds)


def test_encode_frame_with_masking_beats_the_reference_loop():
    payload = b"\x5a" * (4 * 1024 * 1024)
    started = time.perf_counter()
    wire = transport.encode_frame(transport.OP_TEXT, payload, mask=True)
    encode_seconds = time.perf_counter() - started
    started = time.perf_counter()
    _reference_mask(payload, b"\x01\x02\x03\x04")
    loop_seconds = time.perf_counter() - started
    assert len(wire) == len(payload) + transport.MAX_FRAME_HEADER_BYTES
    assert encode_seconds < loop_seconds, (encode_seconds, loop_seconds)


class _ChunkedSocket:
    """A socket double that hands out one pre-chopped chunk per recv()."""

    def __init__(self, chunks):
        self._chunks = list(chunks)
        self.timeout = None
        self.recv_sizes = []
        self.shutdown_calls = 0
        self.closed = False

    def settimeout(self, value):
        self.timeout = value

    def recv(self, size):
        self.recv_sizes.append(size)
        if not self._chunks:
            return b""
        return self._chunks.pop(0)

    def sendall(self, data):
        raise AssertionError("unexpected write")

    def shutdown(self, how):
        self.shutdown_calls += 1

    def close(self):
        self.closed = True


def _client_over(chunks):
    client = transport.WebSocketClient("127.0.0.1", 9)
    client._sock = _ChunkedSocket(chunks)
    client._closed = False
    client._buffer = bytearray()
    client._offset = 0
    return client


def test_recv_frame_assembles_a_large_frame_from_many_chunks():
    payload = bytes(range(256)) * (8 * 1024 * 1024 // 256)
    wire = transport.encode_frame(transport.OP_TEXT, payload, mask=False)
    chunk = 64 * 1024
    chunks = [wire[offset:offset + chunk] for offset in range(0, len(wire), chunk)]
    assert len(chunks) == 129  # 8 MiB + header, 64 KiB per read
    client = _client_over(chunks)
    started = time.perf_counter()
    frame = client._recv_frame()
    elapsed = time.perf_counter() - started
    assert frame.payload == payload
    # The unread window is compacted once a frame is consumed.
    assert client._offset == 0
    assert len(client._buffer) == 0
    # A bytearray + offset cursor is linear; the old immutable `+=` path was O(N^2).
    assert elapsed < 2.0, elapsed


def test_recv_frame_keeps_back_to_back_frames_in_the_buffer():
    first = transport.encode_frame(transport.OP_TEXT, b"one", mask=False)
    second = transport.encode_frame(transport.OP_TEXT, b"two", mask=False)
    client = _client_over([first + second])
    assert client._recv_frame().payload == b"one"
    assert client._recv_frame().payload == b"two"
    assert len(client._buffer) == 0


def test_recv_frame_rejects_an_oversized_frame_from_its_header_alone():
    header = struct.pack("!BBQ", 0x81, 127, transport.MAX_MESSAGE_SIZE + 1)
    client = _client_over([header])
    with pytest.raises(transport.WebSocketError, match="16MB limit"):
        client._recv_frame()


def test_decode_frame_accepts_buffer_views_without_copying_the_payload():
    wire = transport.encode_frame(transport.OP_TEXT, b"view-me", mask=True)
    for view in (bytearray(wire), memoryview(wire)):
        frame, consumed = transport.decode_frame(view)
        assert consumed == len(wire)
        assert frame.payload == b"view-me"
        assert frame.masked is True
    # An incomplete frame stays IncompleteFrame for every accepted buffer type.
    for view in (bytearray(wire[:-1]), memoryview(wire)[:-1]):
        with pytest.raises(transport.IncompleteFrame):
            transport.decode_frame(view)


# ---------------------------------------------------------------------------
# Issue #99: close()/_abort() racing against send/recv must not leak
# AttributeError from a socket that another thread just cleared.
# ---------------------------------------------------------------------------


class _AbortBeforeLock:
    """Abort the client just before the send lock is acquired.

    This pins the #99 TOCTOU window deterministically: the connection is closed
    after send_text() decided the socket was usable, but before the frame write
    would dereference self._sock.
    """

    def __init__(self, client):
        self._client = client
        self._real = client._send_lock
        self._armed = True

    def __enter__(self):
        if self._armed:
            self._armed = False
            self._client._abort()
        self._real.acquire()
        return self

    def __exit__(self, *_exc):
        self._real.release()


class _AbortOnTimeoutSocket(_ChunkedSocket):
    """Abort the client while recv_text() is configuring the read timeout."""

    def __init__(self, chunks, client):
        super().__init__(chunks)
        self._client = client

    def settimeout(self, value):
        super().settimeout(value)
        self._client._abort()


class _FailingSendSocket(_ChunkedSocket):
    def sendall(self, data):
        raise OSError("broken pipe")


class _FailingTimeoutSocket(_ChunkedSocket):
    def settimeout(self, value):
        raise OSError("bad file descriptor")


def test_send_text_races_a_close_and_reports_websocket_error():
    client = _client_over([])
    client._send_lock = _AbortBeforeLock(client)
    with pytest.raises(transport.WebSocketError, match="closed"):
        client.send_text("raced")


def test_recv_text_races_a_close_and_reports_websocket_error():
    client = _client_over([])
    client._sock = _AbortOnTimeoutSocket([], client)
    with pytest.raises(transport.WebSocketError, match="closed"):
        client.recv_text(timeout=0.1)


def test_read_more_after_abort_reports_websocket_error():
    client = _client_over([])
    client._abort()
    with pytest.raises(transport.WebSocketError, match="closed"):
        client._read_more()


def test_send_frame_converts_a_write_failure_into_websocket_error():
    client = _client_over([])
    client._sock = _FailingSendSocket([])
    with pytest.raises(transport.WebSocketError, match="failed to send"):
        client.send_text("boom")
    assert client.connected is False


def test_recv_text_reports_a_failed_timeout_configuration():
    client = _client_over([])
    client._sock = _FailingTimeoutSocket([])
    with pytest.raises(transport.WebSocketError, match="configuring timeout"):
        client.recv_text(timeout=0.1)
    assert client.connected is False


def test_concurrent_close_and_io_never_leak_attribute_error():
    with _connected() as (_gateway, client):
        errors = []
        attempts = []
        stop = threading.Event()

        def closer():
            while not stop.is_set():
                try:
                    client.close()
                    client._abort()
                except BaseException as exc:  # noqa: BLE001 - surfaced below
                    errors.append(exc)
                    return

        def reader():
            while not stop.is_set():
                try:
                    client.recv_text(timeout=0.01)
                    attempts.append("recv")
                except (transport.WebSocketError, TimeoutError):
                    attempts.append("recv")
                except BaseException as exc:  # noqa: BLE001 - surfaced below
                    errors.append(exc)
                    return

        def writer():
            while not stop.is_set():
                try:
                    client.send_text('{"type":"race"}')
                    attempts.append("send")
                except transport.WebSocketError:
                    attempts.append("send")
                except BaseException as exc:  # noqa: BLE001 - surfaced below
                    errors.append(exc)
                    return

        threads = [
            threading.Thread(target=closer, daemon=True),
            threading.Thread(target=reader, daemon=True),
            threading.Thread(target=writer, daemon=True),
        ]
        for thread in threads:
            thread.start()
        deadline = time.monotonic() + 1.0
        while time.monotonic() < deadline and not errors:
            time.sleep(0.01)
        stop.set()
        for thread in threads:
            thread.join(timeout=3.0)
            assert not thread.is_alive()
        assert errors == [], errors
        assert attempts, "the race loop never exercised send/recv"
