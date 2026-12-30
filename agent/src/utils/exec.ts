import { memoryNearLimit } from "./memory";

export interface RunResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

const RUN_TIMEOUT_MS = 10 * 60_000;
const USER_COMMAND_TIMEOUT_MS = 20 * 60_000;
const USER_OUTPUT_LIMIT = 64 * 1024;
// A daemon left behind by a command may keep its output open forever.
const OUTPUT_GRACE_MS = 2000;

// User code (install/build/start) never inherits the agent's env: DEVVER_SECRET lives there.
export function userEnv(
  env: Record<string, string> = {},
): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: "/home/deploy",
    LANG: process.env.LANG ?? "C.UTF-8",
    TZ: process.env.TZ ?? "UTC",
    ...env,
  };
}

const CARRIED = "DEVVER_ENV_";

/**
 * `env` for a process that is root before it becomes the user's (su-exec, PM2): under its own name,
 * a PATH, NODE_OPTIONS or LD_PRELOAD set by the user would run their code as root.
 */
export function carriedEnv(env: Record<string, string>): Record<string, string> {
  const carried: Record<string, string> = { PATH: process.env.PATH ?? "/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" };
  for (const [name, value] of Object.entries(env)) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) carried[CARRIED + name] = value;
  }
  return carried;
}

/** Shell prefix that runs a command with only `env`, given back its names. */
export function restoreEnv(env: Record<string, string>): string {
  const vars = Object.keys(carriedEnv(env))
    .filter((name) => name.startsWith(CARRIED))
    .map((name) => `${name.slice(CARRIED.length)}="$${name}"`);
  return `exec env -i ${vars.join(" ")}`;
}

async function collect(stream: ReadableStream<Uint8Array>, limit: number, save: (text: string) => void) {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of stream) {
    text += decoder.decode(chunk, { stream: true });
    if (text.length > limit * 2) text = text.slice(-limit);
    save(text);
  }
}

interface RunOptions {
  cwd?: string;
  env?: Record<string, string>;
  user?: string;
  timeoutMs?: number;
  /** Keeps only the end of the output. */
  outputLimit?: number;
  onSpawn?: (pid: number) => void;
}

export async function run(argv: string[], opts: RunOptions = {}): Promise<RunResult> {
  const asUser = userEnv(opts.env);
  const cmd = opts.user
    ? ["su-exec", opts.user, "/bin/sh", "-c", `${restoreEnv(asUser)} "$@"`, "sh", ...argv]
    : argv;
  const env = opts.user ? carriedEnv(asUser) : (opts.env ?? process.env);
  const { timeoutMs = RUN_TIMEOUT_MS, outputLimit = Infinity } = opts;
  let timer: Timer | undefined;
  try {
    const proc = Bun.spawn(cmd, { cwd: opts.cwd, env, stdout: "pipe", stderr: "pipe" });
    opts.onSpawn?.(proc.pid);
    let stdout = "";
    let stderr = "";
    const output = Promise.all([
      collect(proc.stdout, outputLimit, (text) => (stdout = text)),
      collect(proc.stderr, outputLimit, (text) => (stderr = text)),
    ]).catch(() => {});
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), timeoutMs);
    });
    const code = await Promise.race([proc.exited, timeout]);
    if (code === undefined) {
      proc.kill("SIGKILL");
      return { ok: false, code: 124, stdout, stderr: `${stderr}\n${argv[0]} timed out`, timedOut: true };
    }
    await Promise.race([output, Bun.sleep(OUTPUT_GRACE_MS)]);
    return { ok: code === 0, code, stdout, stderr };
  } catch (error) {
    return { ok: false, code: 127, stdout: "", stderr: String(error) };
  } finally {
    clearTimeout(timer);
  }
}

export async function runOrThrow(argv: string[], cwd?: string): Promise<string> {
  const result = await run(argv, { cwd });
  if (!result.ok) {
    throw new Error(`${argv.join(" ")} failed:\n${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

/** `outOfMemory`: the command was killed because the pod was about to reach its memory limit. */
export async function runUserCommand(
  command: string,
  cwd: string,
  env: Record<string, string>,
  timeoutMs = USER_COMMAND_TIMEOUT_MS,
): Promise<RunResult & { outOfMemory: boolean }> {
  let outOfMemory = false;
  let timer: Timer | undefined;
  let killGroup = () => false;
  // setsid: the command leads its own process group, so its children are killed with it.
  const result = await run(["setsid", "/bin/sh", "-c", command], {
    cwd,
    env,
    user: "deploy",
    timeoutMs,
    outputLimit: USER_OUTPUT_LIMIT,
    onSpawn: (pid) => {
      killGroup = () => {
        try {
          return process.kill(-pid, "SIGKILL");
        } catch {
          // Not a group leader yet, or already gone.
          return false;
        }
      };
      timer = setInterval(() => {
        if (memoryNearLimit() && killGroup()) outOfMemory = true;
      }, 50);
    },
  });
  clearInterval(timer);
  // What it left in the background, or everything after a timeout.
  killGroup();
  return { ...result, outOfMemory };
}
