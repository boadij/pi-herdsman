// Only this process signals the foreground child. No persistent marker or PID recovery.
import { spawn } from "node:child_process";

const [, , target, initial, https = "443"] = process.argv;
const servePort = Number(https);
const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(target)?.[1];
function allowed(until) {
  const remaining = until - Date.now();
  return Number.isSafeInteger(until) && remaining > 0 && remaining <= 30 * 60_000;
}
let deadline = Number(initial);
if (
  process.platform === "win32" ||
  !port ||
  Number(port) > 65535 ||
  !Number.isInteger(servePort) ||
  servePort < 1 ||
  servePort > 65535 ||
  !allowed(deadline)
)
  process.exit(1);

const args = servePort === 443 ? ["serve", target] : ["serve", "--https=" + servePort, target];
const child = spawn("tailscale", args, { cwd: "/", stdio: "ignore" });
let timer = setTimeout(stop, deadline - Date.now());
let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  clearTimeout(timer);
  child.kill("SIGINT");
  timer = setTimeout(() => {
    child.kill("SIGTERM");
    timer = setTimeout(() => child.kill("SIGKILL"), 2000);
  }, 3000);
}
child.once("error", () => {
  if (!child.pid) process.exit(1);
});
child.once("exit", () => process.exit(stopping ? 0 : 1));
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, stop);
process.stdout.on("error", stop);
process.stdin.on("error", stop);
process.stdin.on("end", stop);
let partial = "";
process.stdin.setEncoding("utf8").on("data", (chunk) => {
  if (stopping) return;
  const lines = (partial + chunk).split("\n");
  partial = lines.pop();
  if (Buffer.byteLength(partial) > 256) return stop();
  for (const line of lines) {
    if (Buffer.byteLength(line) > 256) return stop();
    try {
      const { op, until } = JSON.parse(line);
      if (op !== "renew" || Date.now() >= deadline || !allowed(until)) return stop();
      clearTimeout(timer);
      deadline = until;
      timer = setTimeout(stop, deadline - Date.now());
      process.stdout.write(`${deadline}\n`);
    } catch {
      return stop();
    }
  }
});
