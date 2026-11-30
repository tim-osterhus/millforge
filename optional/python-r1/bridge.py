"""Drive one owned local Jupyter kernel with a serial, bounded private protocol."""

import base64
import importlib.util
import json
import math
import os
from pathlib import Path
import re
import select
import signal
import struct
import subprocess
import sys
import sysconfig
import time
import uuid


MAX_FRAME = 32 * 1024 * 1024
MAX_INPUT_FRAME = 1_572_864
MAX_CONTEXT_BYTES = 1_048_576
MAX_CONTEXT_ITEMS = 64
MAX_PARTS = 64
MAX_ARGS = 16_384
MAX_TEXT = 51_200
MAX_NESTED = 16_384
MAX_STDIN_IN = 8_192
MAX_STDIN_OUT = 16_384
MAX_PROMPT = 1_024
MAX_REPLY = 2_048
NESTED_BIT = 1 << 31
QUERY_TAG = "millforge-query/v1\n"
VALUE_TAG = "millforge-reply/v1\n"
JUPYTER_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
REPLY_WHITESPACE = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
stopping = False

CONTEXT_SETUP = """
def _millforge_bootstrap():
    import base64
    import hashlib
    import json
    items = tuple(map(base64.b64decode, {encoded_items}))
    inventory = [dict(index=index, size_bytes=len(data), sha256=hashlib.sha256(data).hexdigest())
                 for index, data in enumerate(items)]
    encoded = json.dumps(inventory, sort_keys=True, separators=(',', ':')).encode('ascii')

    def context_slice(index, start, end):
        if (type(index) is not int or type(start) is not int or type(end) is not int
                or not 0 <= index < len(items) or not 0 <= start <= end <= len(items[index])
                or end - start > 16_384):
            raise ValueError('invalid context slice')
        return items[index][start:end]

    return context_slice, hashlib.sha256(encoded).hexdigest()

millforge_context_slice, _millforge_context_digest = _millforge_bootstrap()
del _millforge_bootstrap
"""
CONTEXT_EXPRESSION = "millforge_context_digest"
QUERY_SETUP = """
def millforge_query(prompt):
    if type(prompt) is not str:
        raise TypeError('query prompt must be str')
    value = input({query_tag!r} + prompt)
    if not value.startswith({value_tag!r}):
        raise ValueError('invalid query reply')
    return value[{tag_length}:]
""".format(query_tag=QUERY_TAG, value_tag=VALUE_TAG, tag_length=len(VALUE_TAG))


class QueryRefused(ValueError):
    pass


def stop(_signal, _frame):
    global stopping
    stopping = True


def unique_pairs(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate bridge frame field")
        result[key] = value
    return result


def invalid_constant(_value):
    raise ValueError("nonfinite bridge frame number")


def finite_float(value):
    result = float(value)
    if not math.isfinite(result):
        invalid_constant(value)
    return result


def check_deadline(deadline):
    if stopping:
        raise InterruptedError("kernel stop requested")
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError("kernel deadline reached")
    return remaining


def wait_pipe(fd, reading, deadline):
    while True:
        readers = [fd] if reading else []
        writers = [] if reading else [fd]
        ready = select.select(readers, writers, [], min(0.05, check_deadline(deadline)))
        if ready[0] or ready[1]:
            return


def read_exact(source, length, deadline=None, observe=None):
    data = bytearray()
    while len(data) < length:
        if deadline is not None:
            wait_pipe(source.fileno(), True, deadline)
        part = source.read(length - len(data))
        if not part:
            break
        data.extend(part)
        if observe is not None:
            observe(data, len(part))
    return data


def validate_preload_items(items):
    if not isinstance(items, list) or len(items) > MAX_CONTEXT_ITEMS:
        raise ValueError("invalid context items")
    size = 0
    for item in items:
        if not isinstance(item, str):
            raise ValueError("invalid context item")
        data = base64.b64decode(item, validate=True)
        if base64.b64encode(data).decode("ascii") != item:
            raise ValueError("noncanonical context encoding")
        size += len(data)
        if size > MAX_CONTEXT_BYTES:
            raise ValueError("context bytes exceed limit")
        data.decode("utf-8", "strict")


def read_frame(source, query=None, deadline=None):
    def observe_prefix(data, length):
        if query is not None and data[0] & 0x80:
            query.receipt["nested_in"] += length
            query.ledger[0] += length

    prefix = read_exact(source, 4, deadline, observe_prefix)
    marked = bool(prefix and prefix[0] & 0x80)
    if not prefix:
        return None
    if len(prefix) != 4:
        raise ValueError("partial bridge frame header")
    length = struct.unpack(">I", prefix)[0] & (NESTED_BIT - 1)
    if marked != (query is not None) or not 0 < length <= (MAX_NESTED if marked else MAX_INPUT_FRAME):
        raise ValueError("bridge frame exceeds byte limit")
    if query is not None:
        query.charge("nested_in", length)
    data = read_exact(source, length, deadline)
    if len(data) != length:
        raise ValueError("partial bridge frame body")
    call = json.loads(data.decode("utf-8"), object_pairs_hook=unique_pairs,
                      parse_constant=invalid_constant, parse_float=finite_float)
    if not isinstance(call, dict):
        raise ValueError("invalid bridge call fields")
    return call


def read_call(source=None):
    call = read_frame(sys.stdin.buffer if source is None else source)
    if call is None:
        return None
    if (not isinstance(call.get("call_id"), str)
            or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}", call["call_id"])
            or type(call.get("remaining_ms")) is not int or not 1 <= call["remaining_ms"] <= 2_147_483_000):
        raise ValueError("invalid bridge call values")
    if call.get("type") == "preload":
        if set(call) != {"type", "call_id", "remaining_ms", "items"}:
            raise ValueError("invalid preload fields")
        validate_preload_items(call["items"])
        return call
    if set(call) != {"call_id", "code", "remaining_ms", "limit", "query_id"}:
        raise ValueError("invalid bridge call fields")
    code, query_id = call["code"], call["query_id"]
    if (not isinstance(code, str) or not code.strip() or "\0" in code
            or len(json.dumps({"code": code}, ensure_ascii=False, separators=(",", ":")).encode("utf-8")) > MAX_ARGS
            or query_id is not None and (type(query_id) is not int or not 1 <= query_id <= 2**53 - 1)
            or type(call["limit"]) is not int or not 0 <= call["limit"] <= MAX_TEXT):
        raise ValueError("invalid bridge call values")
    return call


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")


def frame(value):
    data = encode(value)
    if not 0 < len(data) <= MAX_FRAME:
        raise ValueError("bridge response exceeds frame limit")
    sys.stdout.buffer.write(struct.pack(">I", len(data)))
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()


class QueryExchange:
    """Cell-local receipts with a shared invocation pipe ledger."""

    def __init__(self, call, source, ledger):
        self.call_id = call["call_id"]
        self.source = source
        self.ledger = ledger
        self.receipt = {"query_id": call["query_id"], "problem": None, "nested_in": 0, "nested_out": 0,
                        "stdin_in": 0, "stdin_out": 0, "stdin_reply": "not_sent"}

    def charge(self, direction, length):
        if self.ledger[0] + length > MAX_NESTED:
            raise QueryRefused("PROTOCOL")
        self.ledger[0] += length
        self.receipt[direction] += length

    def send_prompt(self, execute_id, stdin_id, prompt, deadline):
        body = encode({"type": "query", "call_id": self.call_id, "query_id": self.receipt["query_id"],
                       "execute_id": execute_id, "stdin_id": stdin_id, "prompt": prompt})
        if not 0 < len(body) <= MAX_NESTED:
            raise QueryRefused("PROTOCOL")
        wire = struct.pack(">I", NESTED_BIT | len(body)) + body
        check_deadline(deadline)
        self.charge("nested_out", len(wire))
        fd = sys.stdout.fileno()
        pending = memoryview(wire)
        while pending:
            wait_pipe(fd, False, deadline)
            # POLLOUT guarantees room for a pipe's atomic write size, not a full frame.
            pending = pending[os.write(fd, pending[:512]):]

    def read_reply(self, deadline):
        try:
            reply = read_frame(self.source, self, deadline)
            if (reply is None or set(reply) != {"type", "call_id", "query_id", "text"}
                    or reply["type"] != "reply" or reply["call_id"] != self.call_id
                    or type(reply["query_id"]) is not int or reply["query_id"] != self.receipt["query_id"]):
                raise ValueError("invalid or stale reply")
            text = reply["text"]
            if type(text) is not str or not text.strip(REPLY_WHITESPACE) or not 1 <= len(text.encode("utf-8")) <= MAX_REPLY:
                raise ValueError("invalid reply text")
        except (ValueError, RecursionError) as error:
            raise QueryRefused("PROTOCOL") from error
        return text


class Kernel:
    """One socket reader and one cell at a time. The kernel stays in the worker group."""

    def __init__(self, directory, zmq, session, connection):
        self.zmq = zmq
        self.session = session
        self.context = zmq.Context()
        self.poller = zmq.Poller()
        self.sockets = []
        self.child = None
        self.remaining = MAX_FRAME
        self.in_flight = False
        self.query_used = False
        prefix = str(directory / "kernel")
        filename = str(directory / "connection.json")
        try:
            _, addresses = connection(fname=filename, ip=prefix, transport="ipc", key=session.key)
            for name in ("shell", "iopub", "stdin", "hb", "control"):
                if len(os.fsencode(f"{prefix}-{addresses[f'{name}_port']}")) >= 108:
                    raise ValueError("kernel socket path is too long")
            identity = uuid.uuid4().hex.encode("ascii")
            self.shell = self._connect(zmq.DEALER, prefix, addresses["shell_port"], identity)
            self.iopub = self._connect(zmq.SUB, prefix, addresses["iopub_port"])
            self.stdin = self._connect(zmq.DEALER, prefix, addresses["stdin_port"], identity, MAX_STDIN_OUT)
            self.child = subprocess.Popen(
                [sys.executable, "-I", "-B", "-m", "ipykernel_launcher", "-f", filename,
                 "--HistoryManager.enabled=False", "--IPKernelApp.no_stdout=False", "--IPKernelApp.no_stderr=False"],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
        except BaseException:
            self.close()
            raise

    def _connect(self, kind, prefix, port, identity=None, max_message=MAX_FRAME):
        socket = self.context.socket(kind)
        self.sockets.append(socket)
        socket.setsockopt(self.zmq.LINGER, 0)
        socket.setsockopt(self.zmq.RCVHWM, MAX_PARTS)
        socket.setsockopt(self.zmq.MAXMSGSIZE, max_message)
        socket.setsockopt(self.zmq.SNDTIMEO, 100)
        if kind == self.zmq.SUB:
            socket.setsockopt(self.zmq.SUBSCRIBE, b"")
        if identity is not None:
            socket.setsockopt(self.zmq.IDENTITY, identity)
        socket.connect(f"ipc://{prefix}-{port}")
        self.poller.register(socket, self.zmq.POLLIN)
        return socket

    def _receive(self, socket, query=None):
        parts = []
        stdin = socket is self.stdin
        if stdin and query is None:
            raise QueryRefused("UNEXPECTED_STDIN")
        wire_bytes = 0
        while True:
            if len(parts) >= MAX_PARTS:
                if stdin:
                    raise QueryRefused("PROTOCOL")
                raise OverflowError("kernel multipart part count exceeds limit")
            part = socket.recv(copy=False)
            size = len(part)
            self.remaining -= size
            if stdin:
                wire_bytes += size
                query.receipt["stdin_in"] += size
                if wire_bytes > MAX_STDIN_IN:
                    raise QueryRefused("STDIN_WIRE_LIMIT")
            if self.remaining < 0:
                raise OverflowError("kernel traffic exceeds invocation byte limit")
            parts.append(bytes(part))
            if not socket.getsockopt(self.zmq.RCVMORE):
                break
        try:
            identities, signed = self.session.feed_identities(parts)
            if stdin and (identities or len(signed) != 5):
                raise ValueError("invalid Jupyter stdin envelope")
            return self.session.deserialize(signed)
        except Exception as error:
            if stdin:
                raise QueryRefused("PROTOCOL") from error
            raise

    def _poll(self, deadline):
        remaining = check_deadline(deadline)
        if self.child.poll() is not None:
            raise RuntimeError("kernel exited before settlement")
        return dict(self.poller.poll(max(1, min(100, int(remaining * 1000)))))

    def _messages(self, ready, query=None):
        for socket in self.sockets:
            if ready.get(socket, 0) & self.zmq.POLLIN:
                yield socket, self._receive(socket, query)

    def ready(self, deadline):
        # Retry only the readiness message. No submitted cell is ever retried.
        while True:
            attempt = min(deadline, time.monotonic() + 0.3)
            request = self.session.send(self.shell, "kernel_info_request")
            try:
                shell_ready = iopub_ready = False
                while not (shell_ready and iopub_ready):
                    for socket, message in self._messages(self._poll(attempt)):
                        if message["parent_header"].get("msg_id") != request["msg_id"]:
                            continue
                        if socket is self.shell and message["msg_type"] == "kernel_info_reply":
                            shell_ready = True
                        if socket is self.iopub and message["msg_type"] == "status":
                            iopub_ready = True
                return
            except TimeoutError:
                if time.monotonic() >= deadline:
                    raise

    def accept_prompt(self, message, execute_id, query, deadline):
        content = message["content"]
        if (message["msg_type"] != "input_request" or not isinstance(content, dict)
                or set(content) != {"prompt", "password"} or content["password"] is not False
                or type(content["prompt"]) is not str or not content["prompt"].startswith(QUERY_TAG)):
            raise QueryRefused("UNEXPECTED_STDIN")
        if self.query_used or query.receipt["query_id"] is None:
            raise QueryRefused("QUERY_USED")
        self.query_used = True
        stdin_id = message.get("msg_id")
        if type(stdin_id) is not str or not JUPYTER_ID.fullmatch(stdin_id) or stdin_id == execute_id:
            raise QueryRefused("PROTOCOL")
        prompt = content["prompt"][len(QUERY_TAG):]
        try:
            prompt_size = len(prompt.encode("utf-8"))
        except UnicodeEncodeError as error:
            raise QueryRefused("PROTOCOL") from error
        if not prompt.strip() or not 1 <= prompt_size <= MAX_PROMPT:
            raise QueryRefused("PROMPT_BOUNDS")
        query.send_prompt(execute_id, stdin_id, prompt, deadline)

    def send_input(self, request, text, query, deadline):
        message = self.session.msg("input_reply", content={"value": VALUE_TAG + text}, parent=request)
        parts = self.session.serialize(message)
        size = sum(map(len, parts))
        query.receipt["stdin_out"] = size
        if size > MAX_STDIN_OUT:
            raise QueryRefused("STDIN_WIRE_LIMIT")
        check_deadline(deadline)
        query.receipt["stdin_reply"] = "unknown"
        self.stdin.send_multipart(parts)
        query.receipt["stdin_reply"] = "sent"

    def execute_request(self, cell, deadline, output, report_dispatch, user_expressions=None, query=None):
        check_deadline(deadline)
        request = self.session.msg("execute_request", content={"code": cell, "silent": output is None,
            "store_history": False, "user_expressions": user_expressions or {}, "allow_stdin": query is not None,
            "stop_on_error": True})
        execute_id = request["msg_id"]
        if query is not None and not JUPYTER_ID.fullmatch(execute_id):
            raise QueryRefused("PROTOCOL")
        self.in_flight = True
        report_dispatch("unknown")
        self.session.send(self.shell, request)
        report_dispatch("sent", execute_id)
        reply = None
        idle = False
        stdin_request = None
        reply_fd = query.source.fileno() if query is not None else None

        def observe(socket, message):
            nonlocal reply, idle, stdin_request
            check_deadline(deadline)
            parent = message.get("parent_header")
            active = isinstance(parent, dict) and parent.get("msg_id") == execute_id
            if socket is self.stdin:
                if not active or reply is not None or idle:
                    raise QueryRefused("UNEXPECTED_STDIN")
                self.accept_prompt(message, execute_id, query, deadline)
                stdin_request = message
                self.poller.register(reply_fd, self.zmq.POLLIN)
                return
            if not active:
                return
            kind, content = message["msg_type"], message["content"]
            if socket is self.shell and kind == "execute_reply":
                if stdin_request is not None:
                    raise QueryRefused("PROTOCOL")
                if reply is not None or content.get("status") not in ("ok", "error"):
                    raise ValueError("invalid shell reply")
                reply = content
            if socket is self.iopub and not idle:
                if kind == "status" and content.get("execution_state") == "idle":
                    if stdin_request is not None:
                        raise QueryRefused("PROTOCOL")
                    idle = True
                if output is not None and kind == "stream" and content.get("name") in ("stdout", "stderr"):
                    output.add(content["text"])

        try:
            while reply is None or not idle:
                ready = self._poll(deadline)
                for socket, message in self._messages(ready, query):
                    observe(socket, message)
                if stdin_request is not None and ready.get(reply_fd, 0) & self.zmq.POLLIN:
                    text = query.read_reply(deadline)
                    for socket, message in self._messages(dict(self.poller.poll(0)), query):
                        observe(socket, message)
                    self.send_input(stdin_request, text, query, deadline)
                    self.poller.unregister(reply_fd)
                    stdin_request = None
        finally:
            if stdin_request is not None:
                self.poller.unregister(reply_fd)
        self.in_flight = False
        return reply

    def preload(self, items, deadline, report_dispatch):
        code = CONTEXT_SETUP.format(encoded_items=json.dumps(items, separators=(",", ":"))) + QUERY_SETUP
        reply = self.execute_request(code, deadline, None, report_dispatch, {
            CONTEXT_EXPRESSION: "globals().pop('_millforge_context_digest')",
        })
        if reply["status"] != "ok":
            raise ValueError("context setup failed")
        expressions = reply["user_expressions"]
        expression = expressions[CONTEXT_EXPRESSION]
        value = expression["data"]["text/plain"]
        if set(expressions) != {CONTEXT_EXPRESSION} or expression["status"] != "ok" or not re.fullmatch(r"'[0-9a-f]{64}'", value):
            raise ValueError("invalid context acknowledgement")
        return value[1:-1]

    def execute(self, cell, deadline, output, report_dispatch, query):
        reply = self.execute_request(cell, deadline, output, report_dispatch, query=query)
        if reply["status"] == "error":
            name = str(reply.get("ename", "Error"))[:128]
            detail = str(reply.get("evalue", ""))[:512]
            line = " ".join(f"{name}: {detail}".split()).replace("\0", "")
            output.add(f"\n{line}\n")
        return "completed" if reply["status"] == "ok" else "failed"

    def close(self):
        try:
            if self.child is not None and self.child.poll() is None:
                if self.in_flight:
                    self.child.send_signal(signal.SIGINT)
                    try:
                        self.child.wait(timeout=0.25)
                    except subprocess.TimeoutExpired:
                        pass
                if self.child.poll() is None:
                    self.child.terminate()
                    try:
                        self.child.wait(timeout=0.5)
                    except subprocess.TimeoutExpired:
                        self.child.kill()
                        self.child.wait(timeout=0.5)
        finally:
            for socket in self.sockets:
                socket.close(linger=0)
            self.context.term()


def main():
    collector_path, socket_dir = (Path(value) for value in sys.argv[1:])
    expected_env = Path(sys.executable).parent.parent.resolve()
    if (sys.implementation.name != "cpython" or sys.version_info[:3] != (3, 12, 14)
            or sysconfig.get_config_var("SOABI") != "cpython-312-x86_64-linux-gnu"
            or Path(sys.prefix) != expected_env or sys.prefix == sys.base_prefix):
        raise RuntimeError("interpreter environment differs from admission")

    import ipykernel
    import jupyter_client
    import zmq
    from jupyter_client.connect import write_connection_file
    from jupyter_client.session import Session

    if any(not Path(module.__file__).resolve().is_relative_to(expected_env)
           for module in (ipykernel, jupyter_client, zmq)):
        raise RuntimeError("Python import roots differ from admission")
    if (jupyter_client.__version__, ipykernel.__version__) != ("8.8.0", "7.2.0"):
        raise RuntimeError("Python kernel dependency versions differ from admission")

    spec = importlib.util.spec_from_file_location("millforge_r1_output", collector_path)
    if spec is None or spec.loader is None:
        raise RuntimeError("no loader for admitted output collector")
    collector = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = collector
    spec.loader.exec_module(collector)

    signal.signal(signal.SIGUSR1, stop)
    signal.signal(signal.SIGTERM, stop)
    os.umask(0o077)
    kernel = None
    seen = set()
    ledger = [0]
    first_cell = None
    try:
        # Read ordinary and nested frames from the same unbuffered pipe.
        source = sys.stdin.buffer.raw
        while not stopping:
            call = read_call(source)
            if call is None:
                break
            call_id = call["call_id"]
            preload = call.get("type") == "preload"
            if preload:
                if first_cell is not None:
                    raise ValueError("repeated preload")
                first_cell = call_id
            else:
                if first_cell is None or (not seen and call_id != first_cell) or call_id in seen:
                    raise ValueError("out-of-order cell")
                seen.add(call_id)
            deadline = time.monotonic() + call["remaining_ms"] / 1000
            dispatch = "not_sent"
            query = None if preload else QueryExchange(call, source, ledger)

            def report_dispatch(value, execute_id=None):
                nonlocal dispatch
                dispatch = value
                if value == "sent":
                    dispatch_frame = {"type": "preload_dispatch" if preload else "dispatch",
                                      "call_id": call_id, "dispatch": value}
                    if not preload:
                        dispatch_frame["execute_id"] = execute_id
                    frame(dispatch_frame)

            output = None if preload else collector.OutputCapture(call["limit"])
            inventory_sha256 = None
            problem = None
            settled = False
            try:
                if kernel is None:
                    if stopping:
                        raise InterruptedError("kernel stop requested")
                    session = Session(key=uuid.uuid4().hex.encode("ascii"))
                    kernel = Kernel(socket_dir, zmq, session, write_connection_file)
                    kernel.ready(deadline)
                if preload:
                    inventory_sha256 = kernel.preload(call["items"], deadline, report_dispatch)
                else:
                    if query.receipt["query_id"] != (None if kernel.query_used else len(seen)):
                        raise QueryRefused("PROTOCOL")
                    status = kernel.execute(call["code"], deadline, output, report_dispatch, query)
                settled = True
            except InterruptedError:
                status, problem = "cancelled", "CANCELLED"
            except TimeoutError:
                status, problem = "timeout", "TIMEOUT"
            except OverflowError:
                status, problem = "failed", "OUTPUT_LIMIT"
            except QueryRefused as error:
                if query is not None:
                    query.receipt["problem"] = str(error)
                status, problem = "failed", "TOOL_ERROR"
            except Exception:
                status, problem = "failed", "TOOL_ERROR"
            if preload:
                frame({"type": "preload_end", "call_id": call_id, "dispatch": dispatch,
                       "inventory_sha256": inventory_sha256, "problem": problem})
            else:
                text, truncated = output.result() if settled else ("", False)
                frame({"type": "end", "call_id": call_id, "status": status, "text": text, "truncated": truncated,
                       "dispatch": dispatch, "cell_settled": settled, "problem": problem, "query": query.receipt})
            if problem is not None:
                break
    finally:
        if kernel is not None:
            kernel.close()


if __name__ == "__main__":
    main()
