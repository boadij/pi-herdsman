import { stat, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const smokeModelKey = "pi-herdsman.smoke-model";

export async function resolveConfiguredSmokeModel(
  cwd: string,
  execute: (file: string, args: string[], options: { cwd: string }) => Promise<{ stdout: string }>,
) {
  try {
    const { stdout } = await execute("git", ["config", "--get-all", smokeModelKey], { cwd });
    const line = stdout.replace(/\r?\n$/, "");
    if (/[\r\n]/.test(line)) throw new Error("configure exactly one pi-herdsman.smoke-model");
    if (line.trim()) return line.trim();
  } catch (error) {
    if (!(error && typeof error === "object" && "code" in error && error.code === 1)) throw error;
  }
  throw new Error(
    "smoke model is not configured; run: git config --local pi-herdsman.smoke-model 'provider/model:thinking'",
  );
}

export async function preparePiAuth(
  authLink: string,
  model: string,
  check: (args: string[]) => Promise<unknown>,
) {
  const args = ["auth", "check", "--model", model, "--no-refresh"];
  try {
    await check(args);
    return "ambient";
  } catch {
    const source = resolve(
      process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"),
      "auth.json",
    );
    try {
      if (!(await stat(source)).isFile()) throw new Error("Pi auth source is not a file");
      await symlink(source, authLink);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      throw new Error("Pi auth check failed and no current auth.json is available");
    }
    try {
      await check(args);
      return "auth.json symlink";
    } catch {
      throw new Error("Pi auth check failed with ambient credentials and auth.json");
    }
  }
}
