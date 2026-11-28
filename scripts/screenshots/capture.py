import fcntl, os, pty, select, struct, subprocess, sys, termios, time

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
OUT = sys.argv[1]
WORK = sys.argv[2]
os.makedirs(OUT, exist_ok=True)

server = subprocess.Popen(["bun", os.path.join(ROOT, "scripts/screenshots/server.ts"), WORK], stdout=subprocess.PIPE, text=True)
ready = server.stdout.readline().strip()
assert ready.startswith("READY"), ready
workspace = ready.split(" ", 1)[1]


def session(cols, rows, steps, extra=()):
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(workspace)
        env = dict(os.environ, APZUR_HOME=os.path.join(WORK, "home"), TERM="xterm-256color", COLORTERM="truecolor")
        os.execvpe("bun", ["bun", os.path.join(ROOT, "bin/azcode.ts"), "--provider", "demo", "-m", "demo-model", *extra], env)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    buf = bytearray()

    def pump(seconds):
        end = time.time() + seconds
        while time.time() < end:
            r, _, _ = select.select([fd], [], [], 0.05)
            if r:
                try:
                    data = os.read(fd, 65536)
                except OSError:
                    return
                if not data:
                    return
                buf.extend(data)

    pump(2.5)
    for kind, arg, wait in steps:
        if kind == "type":
            os.write(fd, arg.encode())
        elif kind == "wheel":
            os.write(fd, (("\x1b[<%d;10;10M" % (65 if arg == "down" else 64)) * 3).encode())
        elif kind == "click":
            tmp = os.path.join(OUT, "_click.ansi")
            open(tmp, "wb").write(bytes(buf))
            found = subprocess.run(["bun", os.path.join(ROOT, "scripts/screenshots/find.ts"), tmp, str(cols), str(rows), arg], capture_output=True, text=True)
            assert found.returncode == 0, "text not on screen: " + arg
            x, y = found.stdout.split()
            os.write(fd, ("\x1b[<0;%s;%sM\x1b[<0;%s;%sm" % (int(x) + 2, y, int(x) + 2, y)).encode())
        elif kind == "shot":
            open(os.path.join(OUT, arg + ".ansi"), "wb").write(bytes(buf))
        pump(wait)
    try:
        os.write(fd, b"\x03\x03")
    except OSError:
        pass
    pump(0.5)
    try:
        os.kill(pid, 9)
    except OSError:
        pass


try:
    session(120, 34, [("shot", "welcome", 0.2)])
    session(
        120,
        34,
        [
            ("type", "/", 0.6),
            ("shot", "slash-menu", 0.1),
            ("type", "\x15", 0.3),
            ("type", "add a retry to fetchUser", 0.3),
            ("type", "\r", 4.0),
            ("shot", "permission", 0.1),
            ("type", "y", 3.0),
            ("shot", "conversation", 0.1),
        ],
    )
    session(
        120,
        34,
        [
            ("type", "\x10", 0.8),
            ("shot", "model-picker", 0.1),
            ("type", "\x1b", 0.4),
            ("type", "/providers\r", 0.8),
            ("shot", "providers", 0.1),
        ],
    )
    session(
        120,
        34,
        [
            ("type", "add a retry to fetchUser", 0.3),
            ("type", "\r", 4.0),
            ("click", "Always this session", 3.0),
            ("shot", "click-permission", 0.1),
        ],
    )
    session(
        120,
        34,
        [
            ("type", "\x10", 0.8),
            ("click", "auto/fast", 1.0),
            ("shot", "click-picker", 0.1),
        ],
    )
    session(120, 34, [("type", "/", 0.6), ("wheel", "down", 0.5), ("shot", "wheel-suggest", 0.1)])
    session(
        120,
        34,
        [
            ("type", "/aidlc add a retry to fetchUser\r", 5.0),
            ("shot", "aidlc-questions", 0.1),
            ("type", "b", 4.0),
            ("shot", "aidlc-gate", 0.1),
        ],
        extra=("--permission-mode", "accept-edits"),
    )
    session(
        120,
        34,
        [
            ("type", "check the api module in parallel\r", 3.5),
            ("shot", "agents-running", 0.1),
            ("type", "/agents\r", 0.6),
            ("type", "\x1b[B", 0.3),
            ("type", "x", 1.0),
            ("shot", "agents-panel", 0.1),
            ("type", "\x1b[A", 0.3),
            ("type", "\r", 0.6),
            ("shot", "agents-detail", 0.1),
        ],
    )
    session(70, 28, [("shot", "narrow", 0.2)])
finally:
    server.kill()
