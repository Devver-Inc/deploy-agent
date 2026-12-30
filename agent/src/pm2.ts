import {
  appendFileSync, closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync,
} from "fs";
import { join } from "path";
import { run, runOrThrow, userEnv } from "./utils/exec";

const pm2Home = process.env.PM2_HOME ?? "/root/.pm2";

export type Pm2Status = "online" | "stopped" | "errored" | "launching" | string;

// The PM2 daemon holds the agent's env and merges the CLI env into the app,
// so the shell keeps only the names we set. Values never touch disk.
export function wrapperScript(command: string, env: Record<string, string>): string {
  const keep = Object.keys(env)
    .filter((name) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
    .map((name) => `${name}="$${name}"`)
    .join(" ");
  const quoted = `'${command.replaceAll("'", `'\\''`)}'`;
  return `exec env -i ${keep} /bin/sh -c ${quoted}`;
}

export async function start(
  name: string,
  command: string,
  cwd: string,
  env: Record<string, string>,
): Promise<void> {
  const appEnv = userEnv(env);
  const result = await run(
    [
      "pm2", "start", "/bin/sh", "--name", name, "--cwd", cwd,
      "--interpreter", "none", "--uid", "deploy", "--gid", "deploy",
      "--kill-timeout", "5000", "--log", logFile(name),
      // Never given up: what it crashed on, a database for one, may come back.
      "--max-restarts", "1000000", "--exp-backoff-restart-delay", "100",
      // Else PM2 also writes each line to a second file.
      "--output", "/dev/null", "--error", "/dev/null",
      "--", "-c", wrapperScript(command, appEnv),
    ],
    { env: { ...appEnv, PM2_HOME: pm2Home } },
  );
  if (!result.ok) throw new Error(`pm2 start failed:\n${result.stderr || result.stdout}`);
}

interface Pm2Process {
  name: string;
  pid?: number;
  pm2_env?: { status?: string; restart_time?: number };
}

const jlist = async (): Promise<Pm2Process[]> => JSON.parse(await runOrThrow(["pm2", "jlist"]));

export async function list(): Promise<Map<string, Pm2Status>> {
  return new Map((await jlist()).map((p) => [p.name, p.pm2_env?.status ?? "stopped"]));
}

export async function restarts(name: string): Promise<number> {
  return (await jlist()).find((p) => p.name === name)?.pm2_env?.restart_time ?? 0;
}

/** From PM2's files: asking PM2 takes longer than a leak needs to fill the memory. */
export function pids(): Map<string, number> {
  const dir = `${pm2Home}/pids`;
  return new Map(
    readdirSync(dir).map((file) => [file.replace(/-\d+\.pid$/, ""), Number(readFileSync(join(dir, file), "utf8"))]),
  );
}

/** The process only: its log stays. */
export async function forget(name: string): Promise<void> {
  await run(["pm2", "delete", name]);
}

export async function remove(name: string): Promise<void> {
  await forget(name);
  rmSync(logFile(name), { force: true });
}

export async function restart(name: string): Promise<void> {
  // `pm2 start <name>` reads a dotted name as a script path.
  await runOrThrow(["pm2", "restart", name]);
}

const logDir = `${pm2Home}/logs`;
const logFile = (name: string) => `${logDir}/${name}.log`;

export async function logs(name: string, lines: number): Promise<string> {
  return (await run(["tail", "-n", String(lines), logFile(name)])).stdout;
}

export function note(name: string, message: string): void {
  appendFileSync(logFile(name), `[devver] ${message}\n`);
}

/** PM2 never rotates its logs, and they fill the disk of the node, shared with other projects. */
export function trimLogs(dir = logDir, max = 20 * 1024 * 1024, keep = 5 * 1024 * 1024): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    try {
      const { size } = statSync(file);
      if (size <= max) continue;
      const end = Buffer.alloc(keep);
      const fd = openSync(file, "r");
      try {
        readSync(fd, end, 0, keep, size - keep);
      } finally {
        closeSync(fd);
      }
      // Same file, so PM2, which appends, keeps writing to it.
      writeFileSync(file, end.subarray(end.indexOf("\n") + 1));
    } catch (error) {
      console.error(`trimming ${name}: ${String(error)}`);
    }
  }
}
