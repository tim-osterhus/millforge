"""Installed terminal proof of Harness² campaigns: tui-campaign.py MILLFORGE_BIN OPTIMIZER_BIN [decide|stop]...

The two parts are independent and can run at the same time. Everything is offline. campaign-peer.mjs supplies the scripted models and the campaigns.
"""
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request

started = time.monotonic()
here = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("tui_pty", here / "tui-pty.py")
tui_pty = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tui_pty)


def done(text):
    print(f"{time.monotonic() - started:.0f} s: {text}", flush=True)


class Session(tui_pty.Terminal):
    """A terminal in which the operator chooses entries by their names."""

    mark = 0

    def see(self, text, seconds=120):
        try:
            self.expect(text, start=self.mark, seconds=seconds)
        except AssertionError:
            shown = [line.rstrip() for line in self.text()[self.mark:].splitlines() if line.strip(" ─")]
            raise AssertionError(f"{text!r} did not appear in:\n" + "\n".join(shown[-60:])) from None

    def command(self, text, expected, seconds=120):
        self.mark = len(self.text())
        self.send(text.encode() + b"\r")
        self.see(expected, seconds)

    def choose(self, entry, expected, seconds=120):
        self.see(entry)
        for _ in range(10):
            time.sleep(0.15)
            self.pump(0.05)
            marked = [line.split("→ ", 1)[1].strip() for line in self.text()[self.mark:].splitlines() if "→ " in line]
            if marked and marked[-1].startswith(entry):
                break
            self.send(b"\x1b[B")
        else:
            raise AssertionError((entry, self.text()[-2500:]))
        self.command("", expected, seconds)

    def settle(self):
        size = -1
        while size != len(self.output):
            size = len(self.output)
            self.pump(0.5)

    def escape(self):
        self.send(b"\x1b")
        self.settle()  # Text right after Escape would be read as an Alt key.

    def close(self):
        # A short optimizer command is not interrupted, so the launcher can need a while.
        if self.proc.poll() is None:
            self.proc.terminate()
            self.proc.wait(timeout=60)
        super().close()

    def leave(self):
        self.send(b"/quit\r")


def eventually(check, description, seconds=120):
    end = time.monotonic() + seconds
    while not check():
        assert time.monotonic() < end, description
        time.sleep(0.1)


def processes(marker):
    found = []
    for entry in Path("/proc").iterdir():
        if entry.name.isdigit():
            try:
                if os.fsencode(marker) in (entry / "cmdline").read_bytes():
                    found.append(int(entry.name))
            except OSError:
                pass
    return [pid for pid in found if pid not in (os.getpid(), peer_pid)]


class Journey:
    """The scripted campaigns, and an operator who opens them in the installed terminal UI."""

    def __init__(self, cli, optimizer, root, *names):
        global peer_pid
        self.cli, self.root = cli, root
        self.workspace, self.temp = root / "work", root / "tmp"
        for directory in (root / "home", self.workspace, self.temp):
            directory.mkdir(parents=True)
        self.peer = subprocess.Popen(["node", here / "campaign-peer.mjs", cli, optimizer, root / "campaigns", *names], stdout=subprocess.PIPE, text=True)
        peer_pid = self.peer.pid
        ready = json.loads(self.peer.stdout.readline())
        self.campaigns, self.control, self.optimizer = ready["campaigns"], ready["control"], ready["bin"]
        self.env = {"HOME": str(root / "home"), "PATH": os.environ["PATH"], "TERM": "xterm-256color", "LANG": "C.UTF-8", "TMPDIR": str(self.temp)}

    def close(self):
        self.peer.terminate()
        self.peer.wait(timeout=10)

    def with_optimizer_on_path(self):
        self.env["PATH"] = f'{Path(self.optimizer).parent}:{self.env["PATH"]}'

    def state(self, name):
        with urllib.request.urlopen(self.control + "/state") as reply:
            return json.load(reply)[name]

    def session(self, *args):
        terminal = Session([str(self.cli), *args], self.env, self.workspace)
        terminal.resize(250, 50)  # Wide enough for a path on one line.
        terminal.expect("in-memory session", seconds=30)
        terminal.settle()
        return terminal

    def prepare(self, terminal, name, expected="It is prepared and has not been started."):
        terminal.command("/millforge harness2", "Prepare a campaign")
        terminal.choose("Prepare a campaign", "Campaign file")
        terminal.command(self.campaigns[name]["author"], "Which profile should the campaign improve?")
        terminal.choose("The one of the campaign file", "New directory for the prepared campaign")
        terminal.command(self.campaigns[name]["dir"], expected)

    def prepare_with(self, terminal, name, profile, new):
        terminal.command("/millforge harness2", "Prepare a campaign")
        terminal.choose("Prepare a campaign", "Campaign file")
        terminal.command(self.campaigns[name]["author"], "Which profile should the campaign improve?")
        terminal.choose("Another profile directory", "Directory of the profile")
        terminal.command(str(profile), "A campaign with another profile is a new campaign.")
        terminal.command(new, "New directory for the prepared campaign")
        terminal.command(str(self.root / new), "It is prepared and has not been started.")
        terminal.see(f"Campaign {new} in {self.root / new}")

    def start(self, terminal, name):
        terminal.choose("Start it", "needs the approval of its owner")
        terminal.choose("Approve it here", "Type " + name)
        terminal.command(name, f"Campaign {name} is running.")


def decide(cli, optimizer, root):
    """Prepare, start, follow, compare, adopt, select, reopen and decline."""
    test = Journey(cli, optimizer, root, "journey", "declined")
    journey, declined = test.campaigns["journey"], test.campaigns["declined"]
    prepared = "It is prepared and has not been started."
    try:
        terminal = test.session("tui", "--profile", journey["profile"])
        try:
            terminal.command("/millforge profile", f'Profile directory "{journey["profile"]}"')
            terminal.see("Pi 1.4.0 (default) in")
            test.prepare(terminal, "journey", "Harness² is not installed here")
            terminal.choose("Give the path of its executable", "Path of millforge-optimize")
            terminal.command(test.optimizer, prepared)
            for text in ("the one of this session", "Name the bin of the valve.", "in 7 steps", "Owner: owner"):
                terminal.see(text)
            # A wrong name starts nothing.
            terminal.choose("Start it", "needs the approval of its owner")
            terminal.choose("Approve it here", "Type journey")
            terminal.command("yes", prepared)
            assert test.state("journey")["runs"] == 0
            test.start(terminal, "journey")
            terminal.command("session question", "SESSION_ANSWER")
            terminal.see("Campaign journey ended: completed.", seconds=300)
            done("prepared, started and finished, with the session in use")

            terminal.command("/millforge harness2 " + journey["dir"], "Recommendation: composed")
            terminal.see("2 of 2 checks passed")
            terminal.choose("Show the changes of composed", "Changes of composed")
            terminal.see("+ Name the bin first.")
            terminal.mark = len(terminal.text())
            terminal.escape()
            terminal.see("Recommendation: composed")
            assert not Path(journey["destination"]).exists()
            terminal.choose("Adopt composed", "Destination: " + journey["destination"])
            terminal.see("+ Name the bin first.")
            terminal.choose("Adopt composed", "Adopted in " + journey["destination"])
            terminal.choose("Use the adopted profile for new sessions", "This session keeps its profile.")
            terminal.choose("Use it for new sessions", "New sessions use " + journey["destination"])
            terminal.command("/millforge profile", f'Profile directory "{journey["profile"]}"')
            terminal.leave()
            terminal.exit(0)
        finally:
            terminal.close()
        done("compared, adopted and selected; the session kept its profile")
        assert json.loads(test.peer.stdout.readline()) == {"exit": 0, "recommendation": "composed"}

        test.with_optimizer_on_path()
        terminal = test.session()
        try:
            terminal.command("/millforge profile", f'Profile directory "{journey["destination"]}"')
            # Reopened: the decision is shown, and nothing can start or be decided again.
            terminal.command("/millforge harness2 " + journey["dir"], "Adopted in " + journey["destination"])
            view = terminal.text()[terminal.mark:]
            assert "Start it" not in view and "Adopt composed" not in view
            terminal.escape()
            terminal.command("/millforge harness2 " + declined["dir"], "Recommendation: composed")
            terminal.choose("Keep the current profile and decline", "Destination: " + declined["destination"])
            terminal.choose("Decline", "Declined. The decision is recorded in")
            assert [item.name for item in Path(declined["destination"]).iterdir()] == ["adoption.json"]
            terminal.leave()
            terminal.exit(0)
        finally:
            terminal.close()
        assert test.state("journey")["runs"] == 1
        assert not list(test.temp.iterdir()), "a temporary session directory is left"
        done("reopened without a relaunch; another campaign was declined")
    finally:
        test.close()


def stop(cli, optimizer, root):
    """End a running campaign from the menu, by leaving, and by losing the terminal.

    The optimizer gives a worker 1.25 s to end. On a slow host it then records `uncertain`, not `cancelled`.
    Either is right, if the terminal says the same as the record and no process is left.
    """
    test = Journey(cli, optimizer, root, "menu", "quit", "hangup")
    test.with_optimizer_on_path()

    def hold(terminal, name):
        test.prepare(terminal, name)
        test.start(terminal, name)
        eventually(lambda: test.state(name)["held"] == 1, "the campaign did not reach its model")
        assert processes(test.campaigns[name]["dir"])

    def stopped(name):
        directory = test.campaigns[name]["dir"]
        assert not processes(directory), "a process of the campaign is left"
        result = subprocess.run([test.cli, "optimize", "inspect", "--campaign", directory], env=test.env, capture_output=True, timeout=120)
        assert result.returncode == 0, result.stderr.decode()
        status = json.loads(result.stdout)["status"]
        assert test.state(name)["runs"] == 1 and status in ("cancelled", "uncertain"), result.stdout
        return status

    profile = test.campaigns["menu"]["profile"]
    try:
        terminal = test.session("tui", "--profile", profile)
        try:
            # The optimizer also accepts the campaign file for another profile that fits it.
            other = test.root / "other"
            shutil.copytree(profile, other)
            changed = json.loads((other / "profile.json").read_text())
            (other / "profile.json").write_text(json.dumps({**changed, "instructions": changed["instructions"] + " Be brief."}))
            test.prepare_with(terminal, "menu", other, "derived")
            terminal.see("not the one of this session")
            terminal.escape()
            done("prepared the campaign file for another profile")
            hold(terminal, "menu")
            terminal.command("/millforge harness2", "Campaign menu (running)")
            terminal.choose("Campaign menu (running)", "It is running.")
            terminal.choose("Cancel the campaign", "A cancelled campaign cannot be started again.")
            terminal.choose("Cancel the campaign", "Campaign menu ended: ")
            terminal.see("Open them with /millforge harness2.")
            status, view = stopped("menu"), terminal.text()[terminal.mark:]
            assert f"Campaign menu ended: {status}." in view and ("Their end was not confirmed." in view) == (status == "uncertain"), view
            terminal.command("/millforge harness2 " + test.campaigns["menu"]["dir"], "It cannot be started again.")
            assert "Start it" not in terminal.text()[terminal.mark:]
            terminal.escape()
            done(f"ended from the menu: {status}")

            hold(terminal, "quit")
            terminal.mark = len(terminal.text())
            terminal.leave()
            terminal.see("This waits for its processes to end.")
            code = terminal.proc.wait(timeout=60)
            view = terminal.exit(code)[terminal.mark:]
            status = stopped("quit")
            assert (code, "Stopped." in view, "Their end was not confirmed." in view) == ((0, True, False) if status == "cancelled" else (3, False, True)), (code, status, view)
            done(f"leaving ended the running campaign: {status}")
        finally:
            terminal.close()

        terminal = test.session("tui", "--profile", profile)
        try:
            hold(terminal, "hangup")
            os.close(terminal.master)
            terminal.master = os.open(os.devnull, os.O_RDONLY)
            assert terminal.proc.wait(timeout=60) == 129
            status = stopped("hangup")
        finally:
            terminal.close()
        assert not list(test.temp.iterdir()), "a temporary session directory is left"
        done(f"losing the terminal ended the running campaign: {status}")
    finally:
        test.close()


if __name__ == "__main__":
    if not sys.platform.startswith("linux"):
        raise SystemExit("Run the campaign journey on Linux")
    parts = {"decide": decide, "stop": stop}
    for part in sys.argv[3:] or parts:
        with tempfile.TemporaryDirectory(prefix=f"millforge-campaign-{part}-") as directory:
            parts[part](Path(sys.argv[1]).absolute(), Path(sys.argv[2]).absolute(), Path(directory).resolve())
        print(f"installed campaign proof passed: {part}")
