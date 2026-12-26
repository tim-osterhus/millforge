"""Installed terminal proof for Linux and macOS: tui-session.py MILLFORGE_BIN [APPROVED_PROJECT].

It covers a session, interruption, resizing, choosing a profile, exit and terminal restoration, against a scripted loopback model.
APPROVED_PROJECT holds the installation of MILLFORGE_BIN when it runs on an approved Pi. Its approval is then withdrawn and
restored while a session is open.
"""
import importlib.util
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

spec = importlib.util.spec_from_file_location("tui_campaign", Path(__file__).resolve().parent / "tui-campaign.py")
tui_campaign = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tui_campaign)
eventually = tui_campaign.eventually

# The shell keeps the terminal, as it does for a user, and reports its settings before and after.
SHELL = 'trap : TERM HUP; echo "before=$(stty -g)"; "$@"; code=$?; echo "after=$(stty -g) code=$code"'
interrupted = threading.Event()


class Session(tui_campaign.Session):
    def __init__(self, cli, args, env, cwd):
        super().__init__(["/bin/sh", "-c", SHELL, "sh", str(cli), *args], env, cwd)

    def ended(self, code):
        self.see(f" code={code}", 30)
        before, after = (re.search(rf"{name}=(\S+)", self.text())[1] for name in ("before", "after"))
        assert before == after, "terminal settings changed"
        assert self.proc.wait(timeout=10) == 0


class Peer(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_POST(self):
        asked = json.dumps(json.loads(self.rfile.read(int(self.headers["Content-Length"])))["messages"][-1])
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()

        def frame(delta, reason=None):
            value = {"id": "test", "object": "chat.completion.chunk", "created": 1, "model": "fixture-model", "choices": [{"index": 0, "delta": delta, "finish_reason": reason}]}
            self.wfile.write(b"data: " + json.dumps(value).encode() + b"\n\n")
            self.wfile.flush()

        if "hold" in asked:
            frame({"role": "assistant", "content": "PARTIAL_ANSWER"})
            try:
                for _ in range(3000):
                    time.sleep(0.01)
                    frame({"content": "."})
            except OSError:
                interrupted.set()
            return
        frame({"role": "assistant", "content": "ANSWER_TO_" + re.search(r"question(\d)", asked)[1]})
        frame({}, "stop")
        self.wfile.write(b"data: [DONE]\n\n")


def write_profile(directory, name, origin):
    limits = {"model_requests": 8, "tool_calls": 8, "elapsed_seconds": 60, "model_timeout_seconds": 20, "tool_timeout_seconds": 20, "input_bytes": 262144,
              "context_bytes": 1048576, "output_bytes": 65536, "tool_output_bytes": 262144, "trace_bytes": 1048576}
    overrides = {"name": "fixture-model", "input": ["text"], "cost": None, "reasoning": False, "thinkingLevelMap": {}, "contextWindow": 100000, "maxTokens": 4096}
    tui_campaign.tui_pty.write_json(directory / "profile.json", {
        "schema": "millforge-profile/v7", "profile_id": name, "revision": 1, "mode": "agent", "runtime": {"binding_version": 3, "requires": ["agent", "openai-completions"]},
        "model": {"provider": "fixture", "api": "openai-completions", "id": "fixture-model", "base_url": origin + "/v1", "auth": {"kind": "none"}, "context_tokens": 100000,
                  "max_output_tokens": 1024, "metadata": {"source": "operator", "overrides": overrides}, "compat": {"maxTokensField": "max_tokens"}},
        "instructions": "Follow the fixture.", "sampling": {"temperature": None, "top_p": None}, "tools": ["read"], "assets": [], "capabilities": {"extensions": [], "packages": []},
        "terminal": {"format": "text", "required_keys": [], "outcome_key": None, "outcomes": []}, "limits": limits})


def run(cli, project, root, origin):
    workspace, temp, first, second = (root / name for name in ("work", "tmp", "first", "second"))
    workspace.mkdir()
    temp.mkdir()
    write_profile(first, "first", origin)
    write_profile(second, "second", origin)
    # No `millforge-optimize` is on this PATH.
    node = subprocess.run(["node", "-p", "process.execPath"], capture_output=True, text=True, check=True).stdout.strip()
    env = {"HOME": str(root / "home"), "PATH": f"{Path(node).parent}:/usr/bin:/bin", "TERM": "xterm-256color", "LANG": "en_US.UTF-8", "TMPDIR": str(temp)}
    installed = f"({'approved' if project else 'default'}) in"

    def session(*args):
        terminal = Session(cli, args, env, workspace)
        terminal.resize(250, 50)
        terminal.expect("in-memory session", seconds=60)
        terminal.settle()
        return terminal

    def ask(terminal, number):
        terminal.command(f"question{number}", f"ANSWER_TO_{number}")

    terminal = session("tui", "--profile", str(first))
    try:
        terminal.command("/millforge profile", f'Profile directory "{first}"')
        version = re.search(rf"Pi (\S+) {re.escape(installed)}", terminal.text())[1]
        terminal.see(f"first r1 · Pi {version}")
        assert re.search(rf'{re.escape(installed)} "/\S+/node_modules/@earendil-works/pi-coding-agent"', terminal.text()), "the installation is not named"
        ask(terminal, 1)
        terminal.command("hold", "PARTIAL_ANSWER")
        terminal.escape()
        eventually(interrupted.is_set, "the interrupted request stayed open", 20)
        terminal.resize(90, 24)
        terminal.settle()
        ask(terminal, 2)
        terminal.resize(250, 50)
        terminal.settle()
        # A choice for later sessions, and a campaign without the optimizer.
        terminal.command(f"/millforge select {second}", "This session keeps its profile.")
        terminal.choose("Use it for new sessions", f"New sessions use {second}")
        terminal.command(f"/millforge harness2 {second}", "need the default Pi installation" if project else "could not be read")
        if project:
            approval = Path(project) / "millforge-runtime/selection.json"
            aside = approval.with_suffix(".aside")
            approval.rename(aside)
            try:
                ask(terminal, 3)
                terminal.command("/millforge profile", f"Pi {version} {installed}")
                refused = Session(cli, ["tui"], env, workspace)
                try:
                    refused.ended(2)
                    assert "RUNTIME_UNAPPROVED" in refused.text() and "in-memory session" not in refused.text(), refused.text()
                finally:
                    refused.close()
            finally:
                aside.rename(approval)
        terminal.send(b"/quit\r")
        terminal.ended(0)
    finally:
        terminal.close()
    # A new session uses the choice. It ends on a signal, and the terminal is still given back.
    terminal = session()
    try:
        terminal.command("/millforge profile", f'Profile directory "{second}"')
        os.killpg(terminal.proc.pid, signal.SIGTERM)
        terminal.ended(143)
    finally:
        terminal.close()
    assert not list(temp.iterdir()), "a temporary session directory is left"
    print(f"installed terminal proof passed on {sys.platform} with Pi {version} {installed[:-3]}")


if __name__ == "__main__":
    peer = ThreadingHTTPServer(("127.0.0.1", 0), Peer)
    threading.Thread(target=peer.serve_forever, daemon=True).start()
    with tempfile.TemporaryDirectory(prefix="millforge-session-") as directory:
        run(Path(sys.argv[1]).absolute(), sys.argv[2] if len(sys.argv) > 2 else None, Path(directory).resolve(), f"http://127.0.0.1:{peer.server_port}")
    peer.shutdown()
