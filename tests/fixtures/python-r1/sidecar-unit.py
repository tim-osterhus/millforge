"""Run with python3 -I. Imports sidecar helpers without starting a kernel."""

import base64
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import struct
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch


SIDECAR = Path(__file__).resolve().parents[3] / "optional" / "python-r1"


def load_source(name):
    spec = importlib.util.spec_from_file_location(name, SIDECAR / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


bridge = load_source("bridge")
collector = load_source("nano_output")


def framed(body, nested=False):
    return struct.pack(">I", len(body) | (bridge.NESTED_BIT if nested else 0)) + body


class Input(io.BytesIO):
    def __init__(self, data):
        super().__init__(data)
        self.read_sizes = []

    def read(self, size=-1):
        self.read_sizes.append(size)
        return super().read(size)


class SidecarUnit(unittest.TestCase):
    def test_collector_charges_marker_and_preserves_utf8_order(self):
        limit = len(collector.MARKER) + 8
        capture = collector.OutputCapture(limit)
        capture.add("🙂á")
        capture.add("日" * limit)
        capture.add("🧪")
        text, truncated = capture.result()
        self.assertTrue(truncated)
        self.assertEqual(text, "🙂" + collector.MARKER.decode() + "🧪")
        self.assertEqual(len(text.encode()), limit)

    def test_collector_omits_marker_if_it_does_not_fit(self):
        capture = collector.OutputCapture(3)
        capture.add("éx")
        self.assertEqual(capture.result(), ("éx", False))
        capture.add("🙂")
        self.assertEqual(capture.result(), ("éx", True))
        capture = collector.OutputCapture(0)
        capture.add("é")
        self.assertEqual(capture.result(), ("", True))

    def test_read_rejects_an_oversized_header_before_body_read(self):
        self.assertEqual(bridge.MAX_FRAME, 32 * 1024 * 1024)
        source = Input(struct.pack(">I", bridge.MAX_INPUT_FRAME + 1))
        with patch.object(sys, "stdin", SimpleNamespace(buffer=source)):
            with self.assertRaisesRegex(ValueError, "exceeds byte limit"):
                bridge.read_call()
        self.assertEqual(source.read_sizes, [4])

    def test_read_preserves_code_and_refuses_invalid_frame_values(self):
        call = {"call_id": "fixture", "code": "print('日本語')\n", "remaining_ms": 100, "limit": 8, "query_id": 1}
        body = json.dumps(call, ensure_ascii=False).encode()
        with patch.object(sys, "stdin", SimpleNamespace(buffer=io.BytesIO(framed(body)))):
            self.assertEqual(bridge.read_call(), call)
            self.assertIsNone(bridge.read_call())
        for value in [b"\x00", framed(body)[:-1], framed(body + b"{}"), framed(b'{"code":"a","code":"b"}'),
                      framed(json.dumps({**call, "extra": 1}).encode()), framed(body.replace(b"fixture", b"\xff")),
                      framed(body, nested=True), framed(body.replace(b'"query_id": 1', b'"query_id": NaN'))]:
            with self.subTest(value=value), patch.object(sys, "stdin", SimpleNamespace(buffer=io.BytesIO(value))):
                with self.assertRaises(ValueError):
                    bridge.read_call()

    def test_write_checks_encoded_bytes_before_writing_a_header(self):
        body = '{"text":"🧪"}'.encode()
        output = io.BytesIO()
        with patch.object(sys, "stdout", SimpleNamespace(buffer=output)):
            with patch.object(bridge, "MAX_FRAME", len(body) - 1), self.assertRaisesRegex(ValueError, "exceeds frame limit"):
                bridge.frame({"text": "🧪"})
            self.assertEqual(output.getvalue(), b"")
            with patch.object(bridge, "MAX_FRAME", len(body)):
                bridge.frame({"text": "🧪"})
        self.assertEqual(output.getvalue(), framed(body))

    def test_preload_frame_checks_canonical_encoding_and_bounds(self):
        preload = {"type": "preload", "call_id": "first", "remaining_ms": 100, "items": ["", "w6k="]}
        with patch.object(sys, "stdin", SimpleNamespace(buffer=io.BytesIO(framed(json.dumps(preload).encode())))):
            self.assertEqual(bridge.read_call(), preload)
        cases = [["A==="], ["w6l="], ["/w=="], [False], [""] * (bridge.MAX_CONTEXT_ITEMS + 1),
                 [base64.b64encode(b"x" * (bridge.MAX_CONTEXT_BYTES + 1)).decode("ascii")]]
        for items in cases:
            body = json.dumps({**preload, "items": items}).encode()
            with patch.object(sys, "stdin", SimpleNamespace(buffer=io.BytesIO(framed(body)))):
                with self.assertRaises(ValueError):
                    bridge.read_call()

    def test_context_setup_preserves_exact_bytes_and_confines_slice_return(self):
        raw_items = ["é🧪".encode(), b"", b"'\\n# bytes as data", b"x" * 16_385]
        items = [base64.b64encode(value).decode("ascii") for value in raw_items]
        namespace = {}
        exec(bridge.CONTEXT_SETUP.format(encoded_items=json.dumps(items)), namespace)
        slice_context = namespace["millforge_context_slice"]
        self.assertEqual(slice_context(0, 1, 3), b"\xa9\xf0")
        self.assertEqual(slice_context(1, 0, 0), b"")
        self.assertEqual(slice_context(2, 0, len(raw_items[2])), raw_items[2])
        for arguments in [(False, 0, 1), (0, True, 1), (0, 1, 0), (0, 0, 7), (9, 0, 0), (3, 0, 16_385)]:
            with self.assertRaisesRegex(ValueError, "^invalid context slice$"):
                slice_context(*arguments)
        inventory = [{"index": index, "size_bytes": len(value), "sha256": hashlib.sha256(value).hexdigest()}
                     for index, value in enumerate(raw_items)]
        encoded = json.dumps(inventory, sort_keys=True, separators=(",", ":")).encode("ascii")
        self.assertEqual(namespace["_millforge_context_digest"], hashlib.sha256(encoded).hexdigest())

    def test_query_setup_uses_exact_tags_and_types(self):
        prompts = []

        def fake_input(prompt):
            prompts.append(prompt)
            return bridge.VALUE_TAG + "result"

        namespace = {"input": fake_input}
        exec(bridge.QUERY_SETUP, namespace)
        query = namespace["millforge_query"]
        self.assertEqual(query("prompt"), "result")
        self.assertEqual(prompts, [bridge.QUERY_TAG + "prompt"])
        with self.assertRaises(TypeError):
            query(b"prompt")
        namespace["input"] = lambda _prompt: "untagged"
        with self.assertRaises(ValueError):
            query("prompt")

    def test_nested_prefix_is_charged_before_body_read(self):
        call = {"call_id": "fixture", "query_id": 2}
        for prefix, balance in [
            (struct.pack(">I", bridge.NESTED_BIT | (bridge.MAX_NESTED + 1)), 0),
            (struct.pack(">I", bridge.NESTED_BIT | 12), bridge.MAX_NESTED - 10),
        ]:
            source = Input(prefix)
            ledger = [balance]
            query = bridge.QueryExchange(call, source, ledger)
            with self.assertRaisesRegex(bridge.QueryRefused, "PROTOCOL"):
                query.read_reply(None)
            self.assertEqual(source.read_sizes, [4])
            self.assertEqual(query.receipt["nested_in"], 4)
            self.assertEqual(ledger, [balance + 4])

    def test_rejects_ambiguous_and_stale_nested_replies(self):
        call = {"call_id": "fixture", "query_id": 2}
        reply = {"type": "reply", **call, "text": "完了"}
        body = bridge.encode(reply)
        meter = [0]
        query = bridge.QueryExchange(call, Input(framed(body, nested=True)), meter)
        self.assertEqual(query.read_reply(None), "完了")
        self.assertEqual(query.receipt["nested_in"], len(body) + 4)
        self.assertEqual(meter, [len(body) + 4])
        for wire in [
            framed(body), framed(bridge.encode({**reply, "call_id": "previous"}), nested=True),
            framed(bridge.encode({**reply, "query_id": 1}), nested=True),
            framed(bridge.encode({**reply, "text": "x" * (bridge.MAX_REPLY + 1)}), nested=True),
            framed(body[:-1] + b',"text":"duplicate"}', nested=True),
            framed(b'{"type":"reply","call_id":"fixture","query_id":2,"text":"\\ud800"}', nested=True),
        ]:
            query = bridge.QueryExchange(call, Input(wire), [0])
            with self.subTest(wire=wire[:100]), self.assertRaisesRegex(bridge.QueryRefused, "PROTOCOL"):
                query.read_reply(None)


if __name__ == "__main__":
    unittest.main()
