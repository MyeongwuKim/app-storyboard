import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const bin = fileURLToPath(new URL("../../packages/cli/bin/app-storyboard.js", import.meta.url));
export const canRunTerminal = process.platform !== "win32" && spawnSync("python3", ["--version"]).status === 0;

// Allocate a controlling terminal so Ink sees a real TTY and Ctrl+C generates SIGINT.
const ptyScript = `
import errno, fcntl, json, os, pty, signal, struct, sys, termios, time
answers, rows, columns, auto_exit = json.load(sys.stdin)
pid, master = pty.fork()
if pid == 0:
    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))
    os.execv(sys.argv[1], sys.argv[1:])
signal.signal(signal.SIGTERM, lambda *_: os.killpg(pid, signal.SIGTERM))
buffer = b""
index = 0
exit_sent = False
scope_sent = False
try:
    while True:
        try:
            data = os.read(master, 8192)
        except OSError as err:
            if err.errno == errno.EIO: break
            raise
        if not data: break
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()
        if auto_exit and not scope_sent and b"Analysis scope" in data:
            os.write(master, bytes((49, 13)))
            scope_sent = True
        if auto_exit and index == len(answers) and not exit_sent:
            buffer += data
            if b"Analysis actions" in buffer:
                os.write(master, bytes((55, 13)))
                exit_sent = True
        elif index < len(answers):
            buffer += data
            prompt, value, *delay = answers[index]
            offset = buffer.find(prompt.encode())
            if offset >= 0:
                buffer = buffer[offset + len(prompt.encode()):]
                index += 1
                if delay: time.sleep(delay[0] / 1000)
                if isinstance(value, dict):
                    os.write(master, value["keys"].encode())
                else:
                    key = {None: b"\\x03", "\\x04": b"\\x04", "\\x1b": b"\\x1b"}.get(value)
                    os.write(master, key or (value + "\\r").encode())
finally:
    os.close(master)
print("\\nPTY answers:", index)
status = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
sys.exit(status if status >= 0 else 128 - status)
`;

export function withTerminal(cwd, env, answers = [], flags = [], observe, { rows = 28, columns = 95, workflow = false } = {}) {
  return new Promise((resolve, reject) => {
    const options = workflow || flags.includes("--viewport") ? flags : [...flags, "--viewport", "desktop"];
    const child = spawn("python3", ["-c", ptyScript, process.execPath, bin, "analyze", ...options],
      { cwd, env: { ...env, TERM: "xterm-256color" }, stdio: ["pipe", "pipe", "pipe"] });
    child.stdin.end(JSON.stringify([answers, rows, columns, !workflow]));
    let output = "";
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, 50_000);
    child.stdout.on("data", (chunk) => { output += chunk; observe?.(output); });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      const answered = Number(/PTY answers: (\d+)/.exec(output)?.[1]);
      if (timedOut) reject(new Error(`Timed out after ${answered}/${answers.length} terminal answers. Waiting for ${answers[answered]?.[0] ?? "CLI exit"}.` +
        (workflow ? "\n" + output.slice(-2500) : "")));
      else resolve({ output, code, answered });
    });
  });
}
