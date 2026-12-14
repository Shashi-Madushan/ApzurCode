"""Drives the real TUI in a pseudo terminal and saves what it printed. Run through run.sh."""
import fcntl, os, pty, select, shutil, struct, subprocess, sys, termios, time

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
OUT, WORK = sys.argv[1], sys.argv[2]
BUN = shutil.which("bun")
UP, DOWN, ENTER, ESC = "\x1b[A", "\x1b[B", "\r", "\x1b"
os.makedirs(OUT, exist_ok=True)


def start_server(home):
    shutil.rmtree(home, ignore_errors=True)
    os.makedirs(home)
    server = subprocess.Popen([BUN, os.path.join(ROOT, "site/capture/server.ts"), home], stdout=subprocess.PIPE, text=True)
    ready = server.stdout.readline().strip()
    assert ready.startswith("READY"), ready
    return server, ready.split(" ", 1)[1]


def clean_env(home):
    keep = {k: os.environ[k] for k in ("PATH", "LANG", "SHELL", "TMPDIR") if k in os.environ}
    return dict(keep, HOME=home, TERM="xterm-256color", COLORTERM="truecolor")


def session(size, cols, rows, steps, env=None):
    """Each scene gets a fresh project, so an earlier scene never changes the next one."""
    home = os.path.join(WORK, "home")
    server, workspace = start_server(home)
    buf = bytearray()

    def launch(*extra):
        buf.clear()
        pid, fd = pty.fork()
        if pid == 0:
            os.chdir(workspace)
            os.execve(BUN, [BUN, os.path.join(ROOT, "bin/azcode.ts"), "--provider", "demo", "-m", "demo-model", *extra], dict(clean_env(home), **(env or {})))
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
        return pid, fd

    def stop():
        try:
            os.kill(pid, 9)
            os.waitpid(pid, 0)
        except OSError:
            pass

    pid, fd = launch()

    def pump(seconds):
        end = time.time() + seconds
        while time.time() < end:
            if select.select([fd], [], [], 0.05)[0]:
                try:
                    data = os.read(fd, 65536)
                except OSError:
                    return
                buf.extend(data)

    pump(2.5)
    for step in steps:
        kind, arg, wait = step
        if kind == "type":
            os.write(fd, arg.encode())
        elif kind == "restart":
            stop()
            pid, fd = launch(*arg)
        else:
            open(os.path.join(OUT, f"{arg}-{size}.ansi"), "wb").write(bytes(buf))
            open(os.path.join(OUT, f"{arg}-{size}.size"), "w").write(f"{cols} {rows}")
        pump(wait)
    stop()
    server.kill()
    server.wait()


ONLY = set(sys.argv[3:])
KEYS = {"GEMINI_API_KEY": "demo-key", "GROQ_API_KEY": "demo-key-1,demo-key-2"}
for size, cols, rows in (("wide", 108, 30), ("mid", 80, 30), ("small", 56, 30)):
    def run(name, steps, r=rows, env=None):
        if not ONLY or name in ONLY:
            session(size, cols, r, steps, env)

    ask = [("type", "add a retry to fetchUser", 0.3), ("type", ENTER, 4.0)]
    run("welcome", [("shot", "welcome", 0.1)], r=20)
    run("mentions", [("type", "explain @ap", 1.2), ("shot", "mentions", 0.1)], r=20)
    run("slash", [("type", "/", 0.7), ("shot", "slash", 0.1)])
    run("edit", ask + [("shot", "permission", 0.1), ("type", "y", 5.0), ("shot", "edit", 0.1), ("type", "/rewind" + ENTER, 1.0), ("type", ENTER, 1.0), ("shot", "rewind", 0.1)], r=36)
    run("secret", [("type", "which api token does this app use?", 0.3), ("type", ENTER, 3.0), ("shot", "secret", 0.1)], r=22)
    run("models", [("type", "\x10", 0.9), ("shot", "models", 0.1)], r=28, env=KEYS)
    run("providers", [("type", "/providers" + ENTER, 0.9), ("type", ENTER, 0.6), ("shot", "providers", 0.1), ("type", DOWN, 0.2), ("type", DOWN, 0.2), ("type", ENTER, 0.5), ("shot", "provider-key", 0.1)], r=28, env=KEYS)
    run("resume", [("type", "explain src/api.ts", 0.3), ("type", ENTER, 2.5), ("restart", ["-c"], 2.5), ("shot", "resume", 0.1)], r=20)
    run("aidlc", [("type", "/aidlc add a retry to fetchUser" + ENTER, 5.0), ("shot", "aidlc-questions", 0.1), ("type", "b", 4.0), ("shot", "aidlc-gate", 0.1)], r=28)
    run("agents", [("type", "check the api module in parallel" + ENTER, 3.6), ("shot", "agents-running", 0.1), ("type", "/agents" + ENTER, 0.8), ("type", DOWN, 1.8), ("shot", "agents-panel", 0.1), ("type", ENTER, 0.7), ("shot", "agents-detail", 0.1)], r=28)
    run("router", [("type", "/router status" + ENTER, 1.0), ("shot", "router", 0.1)], r=26, env=KEYS)
