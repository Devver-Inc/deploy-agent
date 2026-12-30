import { createHash } from "crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "fs";
import { createServer, type AddressInfo } from "net";
import { dirname, join } from "path";
import type { Deployment, DeploymentStatus, Phase, ServiceSpec } from "./contract";
import { prunePackageCaches } from "./caches";
import { config } from "./config";
import { AgentError, toApiError } from "./errors";
import { syncRoutes } from "./nginx";
import * as npmStore from "./npm-store";
import * as pm2 from "./pm2";
import { resolveRuntime } from "./runtime";
import { addRelease, releaseDir, removeRelease } from "./release";
import { store, type Release } from "./store";
import { KeyedAsyncMutex } from "./utils/async-mutex";
import { run, runUserCommand } from "./utils/exec";
import { heaviest, memoryNearLimit, processes } from "./utils/memory";
import { pollUntil } from "./utils/poll-until";
import { resolvePathWithin } from "./utils/validation";

export type Emit = (phase: Phase, durationMs: number) => void;

const lock = new KeyedAsyncMutex();

const LOCKFILES = [
  "package.json", "bun.lock", "bun.lockb", "package-lock.json", "yarn.lock", "pnpm-lock.yaml",
  "requirements.txt", "pyproject.toml", "poetry.lock", "Gemfile", "Gemfile.lock", "go.mod", "go.sum",
];
const BUILD_CACHES = [".next/cache", "node_modules/.vite", "node_modules/.cache"];
const DEPENDENCY_FIELDS = [
  "dependencies", "devDependencies", "optionalDependencies", "peerDependencies",
  "overrides", "resolutions", "workspaces", "packageManager",
];

// Only what decides the installed packages: a new script or a version bump must not
// reinstall. package-lock.json repeats the project's own name and version.
function dependencyInput(file: string, content: Buffer): string | Buffer {
  if (file !== "package.json" && file !== "package-lock.json") return content;
  try {
    const json = JSON.parse(content.toString());
    if (file === "package.json") return JSON.stringify(DEPENDENCY_FIELDS.map((f) => json[f] ?? null));
    const { name: _name, version: _version, packages, ...rest } = json;
    if (packages?.[""]) {
      const { name: _n, version: _v, ...root } = packages[""];
      return JSON.stringify({ ...rest, packages: { ...packages, "": root } });
    }
    return JSON.stringify(rest);
  } catch {
    return content;
  }
}

export function lockHash(servicePath: string, root = "."): string {
  const hash = createHash("sha256").update(root);
  for (const file of LOCKFILES) {
    const path = join(servicePath, file);
    if (existsSync(path)) hash.update(file).update(dependencyInput(file, readFileSync(path)));
  }
  return hash.digest("hex");
}

const servicePathOf = (r: Release) =>
  resolvePathWithin(releaseDir(r.id, r.release), r.service.root);

// Only a hash is stored: an env change must redeploy, but its values never touch disk.
export function envHash(env: Record<string, string> = {}): string {
  const sorted = Object.entries(env).sort(([a], [b]) => a.localeCompare(b));
  return createHash("sha256").update(JSON.stringify(sorted)).digest("hex");
}

function sameDeployment(r: Release, spec: Deployment): boolean {
  return (
    r.repo === spec.repo && r.commit === spec.ref && r.host === spec.host &&
    JSON.stringify(r.service) === JSON.stringify(spec.service) &&
    r.envHash === envHash(spec.env)
  );
}

function statusOf(r: Release, procs: Map<string, pm2.Pm2Status>): DeploymentStatus {
  const proc = procs.get(r.release);
  return {
    id: r.id, repo: r.repo, ref: r.ref, commit: r.commit, host: r.host, startedAt: r.startedAt,
    status: r.stopped ? "stopped" : proc === "online" ? "running" : "failed",
  };
}

async function freePort(): Promise<number> {
  const port = await new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
  // A crashed deployment keeps its port: its URL must not show another app.
  return store.all().some((r) => r.port === port) ? freePort() : port;
}

async function cpInto(flags: string, from: string, to: string): Promise<void> {
  if (!existsSync(from) || existsSync(to)) return;
  await run(["mkdir", "-p", dirname(to)], { user: "deploy" });
  await run(["cp", flags, from, to], { user: "deploy" });
}

const sharedDir = (kind: "node_modules" | "venvs", hash: string) =>
  join(config.paths.caches, kind, hash);

// Shared by every branch with the same lockfile hash and never modified, so a
// build must not write into it: these build caches stay per release.
const NODE_MODULES_CACHES = [".vite", ".cache"];

// `npm ci` would delete the seeded node_modules.
const NPM_INSTALL_ON_SEED = "npm install --no-save";

// Per hash: a deploy waits for another one installing the same lockfile.
const depsLock = new KeyedAsyncMutex();

function sharedNodeModules(
  servicePath: string,
  hash: string,
  install: (command?: string) => Promise<void>,
  useNpmStore: boolean,
) {
  const shared = sharedDir("node_modules", hash);
  return depsLock.run(`node_modules:${hash}`, async () => {
    if (existsSync(shared)) return cpInto("-al", shared, join(servicePath, "node_modules"));

    const seeded = useNpmStore && (await npmStore.seed(servicePath)) > 0;
    await install(seeded ? NPM_INSTALL_ON_SEED : undefined);
    // A custom install command may need none.
    if (!existsSync(join(servicePath, "node_modules"))) return;
    if (useNpmStore) await npmStore.ingest(servicePath);
    const tmp = `${shared}.tmp-${Date.now().toString(36)}`;
    await cpInto("-al", join(servicePath, "node_modules"), tmp);
    for (const cache of NODE_MODULES_CACHES) rmSync(join(tmp, cache), { recursive: true, force: true });
    renameSync(tmp, shared);
  });
}

// A virtualenv stores absolute paths, so it is built in place (no temp + rename)
// and `.ready` marks it complete.
async function sharedVenv(servicePath: string, hash: string, install: () => Promise<void>) {
  const shared = sharedDir("venvs", hash);
  const link = async () => {
    rmSync(join(servicePath, ".venv"), { recursive: true, force: true });
    await run(["ln", "-s", shared, join(servicePath, ".venv")], { user: "deploy" });
  };
  await depsLock.run(`venvs:${hash}`, async () => {
    if (existsSync(join(shared, ".ready"))) return link();
    rmSync(shared, { recursive: true, force: true });
    await run(["mkdir", "-p", dirname(shared)], { user: "deploy" });
    const created = await run(["python", "-m", "venv", shared], { user: "deploy" });
    if (!created.ok) {
      throw new AgentError(422, "INSTALL_FAILED", "Could not create the Python virtualenv.", created.stderr);
    }
    await link();
    try {
      await install();
    } catch (error) {
      rmSync(shared, { recursive: true, force: true });
      throw error;
    }
    writeFileSync(join(shared, ".ready"), "");
  });
}

const inFlight: string[] = [];

export function pruneShared(keep: Set<string>, root = config.paths.caches): void {
  for (const kind of ["node_modules", "venvs"]) {
    const dir = join(root, kind);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      // Temp folders belong to a deploy that is publishing right now.
      if (/^[0-9a-f]{64}$/.test(name) && !keep.has(name)) {
        rmSync(join(dir, name), { recursive: true, force: true });
      }
    }
  }
  // After the shared folders: they hold links to store packages too.
  npmStore.pruneStore(join(root, npmStore.STORE));
}

function pruneUnused(): void {
  pruneShared(new Set([...store.all().map((r) => r.lockHash ?? ""), ...inFlight]));
}

type Runtime = ReturnType<typeof resolveRuntime>;

async function installDependencies(
  servicePath: string,
  hash: string,
  runtime: Runtime,
  installCommand: string | undefined,
  env: Record<string, string>,
): Promise<void> {
  const install = async (command = installCommand) => {
    if (command) await userStep("INSTALL_FAILED", command, servicePath, env);
  };
  const useNpmStore = runtime?.id === "node/npm" && installCommand === runtime.installCommand;
  if (runtime?.id.startsWith("node/")) await sharedNodeModules(servicePath, hash, install, useNpmStore);
  else if (runtime?.id.startsWith("python/")) await sharedVenv(servicePath, hash, install);
  else await install();
}

export function serviceDir(dir: string, root: string | undefined): string {
  try {
    const path = resolvePathWithin(dir, root);
    // The repo can hold a symlink to anywhere.
    if (existsSync(path)) resolvePathWithin(realpathSync(dir), realpathSync(path));
    return path;
  } catch {
    throw new AgentError(400, "INVALID_ROOT", "service.root must stay inside the repository.");
  }
}

const outOfMemory = (what: string, logs: string) =>
  new AgentError(
    422,
    "OUT_OF_MEMORY",
    `${what} was stopped: the service has no memory left. Remove deployments you no longer need, or give the service a larger size.`,
    logs,
  );

async function userStep(code: string, command: string, cwd: string, env: Record<string, string>) {
  const result = await runUserCommand(command, cwd, env);
  if (!result.ok) {
    const logs = `$ ${command}\n${result.stdout}${result.stderr}`.slice(-20_000);
    if (result.outOfMemory) throw outOfMemory(`'${command}'`, logs);
    const reason = result.timedOut ? "was stopped: it took more than 20 minutes" : `exited with code ${result.code}`;
    throw new AgentError(422, code, `'${command}' ${reason}.`, logs);
  }
}

const START_CRASHES = 5;

async function assertRunning(name: string): Promise<void> {
  if (memoryNearLimit()) throw outOfMemory("The app", await pm2.logs(name, 50));
  // PM2 restarts it forever: only a deploy gives up.
  if ((await pm2.restarts(name)) >= START_CRASHES) throw new Error("The process crashed.");
}

const WORKER_CHECK_MS = 5000;

async function waitStarted(name: string, port: number, worker = false, timeoutMs = 60_000): Promise<void> {
  try {
    if (worker) {
      await Bun.sleep(WORKER_CHECK_MS);
      await assertRunning(name);
      if (await pm2.restarts(name)) throw new Error("The process stopped right after its start.");
      return;
    }
    await pollUntil(
      async () => {
        await assertRunning(name);
        // Any answer will do: an API may have nothing on `/`, or an error.
        const response = await fetch(`http://127.0.0.1:${port}/`, {
          redirect: "manual",
          signal: AbortSignal.timeout(1000),
        }).catch(() => undefined);
        return !!response;
      },
      timeoutMs,
      `The app did not answer on port ${port} within ${timeoutMs / 1000}s. It must listen on process.env.PORT. Without an HTTP server, send service.worker: true.`,
      250,
    );
  } catch (error) {
    if (error instanceof AgentError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new AgentError(422, "START_FAILED", message, await pm2.logs(name, 50));
  }
}

function planService(servicePath: string, spec: Deployment) {
  const runtime = resolveRuntime(servicePath);
  const service = { ...spec.service };
  const dev = !!runtime?.devCommand && !service.build && !service.start;
  if (dev) service.start = runtime!.devCommand;
  service.install ??= runtime?.installCommand;
  service.start ??= runtime?.startCommand;
  if (!service.start) {
    throw new AgentError(
      422,
      "NO_START_COMMAND",
      `${runtime ? `Detected '${runtime.id}', but no` : "No"} start command. Send service.start or add a Procfile 'web:' line.`,
    );
  }
  const env = (stage: "install" | "build" | "run") => ({
    ...runtime?.environment(servicePath, stage === "run" && dev ? "dev" : stage),
    ...spec.env,
  });
  return { runtime, service, start: service.start, env };
}

/** Starts a built release and returns the port to route, 0 for a worker. */
async function launch(
  release: string,
  servicePath: string,
  spec: Deployment,
  { runtime, start, env }: ReturnType<typeof planService>,
): Promise<number> {
  const port = await freePort();
  await pm2.start(release, runtime?.prepareStart(start, port, servicePath) ?? start, servicePath, {
    ...env("run"),
    PORT: String(port),
    HOST: "0.0.0.0",
    // Vite rejects unknown Host headers. The whole domain: a branch URL can move here without a restart.
    __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS: `.${config.previewDomain}`,
  });
  await waitStarted(release, port, spec.service.worker);
  return spec.service.worker ? 0 : port;
}

const expectRoute = (host: string, port: number) => (port ? { host, port } : undefined);

/** Starts the release already on the volume, without installing or building; false when it cannot. */
async function resume(current: Release, spec: Deployment): Promise<boolean> {
  if (!existsSync(releaseDir(current.id, current.release))) return false;
  await pm2.forget(current.release);
  try {
    const servicePath = servicePathOf(current);
    const port = await launch(current.release, servicePath, spec, planService(servicePath, spec));
    store.set({ ...current, aliases: spec.aliases ?? [], port, stopped: false, startedAt: new Date().toISOString() });
    await syncRoutes(expectRoute(spec.host, port));
    return true;
  } catch (error) {
    await pm2.forget(current.release);
    store.set({ ...current, port: 0 });
    // A new build would need even more memory.
    if (error instanceof AgentError && error.code === "OUT_OF_MEMORY") throw error;
    console.error(`${current.id} does not start again, building it: ${toApiError(error).message}`);
    return false;
  }
}

let deploying = 0;

export function deploy(id: string, spec: Deployment, emit: Emit = () => {}) {
  return lock.run(id, async () => {
    deploying++;
    try {
      return await deployLocked(id, spec, emit);
    } finally {
      deploying--;
      void prunePackageCaches(() => deploying === 0).catch((error) => console.error("package caches:", String(error)));
    }
  });
}

async function deployLocked(id: string, spec: Deployment, emit: Emit): Promise<DeploymentStatus> {
  let clock = Date.now();
  const phase = (p: Phase) => {
    emit(p, Date.now() - clock);
    clock = Date.now();
  };

  const current = store.get(id);
  if (current && sameDeployment(current, spec)) {
    const procs = await pm2.list();
    if (!current.stopped && procs.get(current.release) === "online") {
      if (JSON.stringify(current.aliases ?? []) !== JSON.stringify(spec.aliases ?? [])) {
        store.set({ ...current, aliases: spec.aliases ?? [] });
        await syncRoutes();
      }
      return statusOf(store.get(id)!, procs);
    }
    if (await resume(current, spec)) {
      phase("start");
      return statusOf(store.get(id)!, await pm2.list());
    }
  }

  const release = `${id}.${Date.now().toString(36)}`;
  let pinned: string | undefined;
  try {
    const dir = await addRelease(spec.repo, id, release, spec.ref);
    const servicePath = serviceDir(dir, spec.service.root);
    const plan = planService(servicePath, spec);
    const { runtime, service, env } = plan;
    phase("checkout");

    const hash = lockHash(servicePath, spec.service.root);
    pinned = hash;
    inFlight.push(hash);
    await installDependencies(servicePath, hash, runtime, service.install, env("install"));
    phase("install");

    const previous = current && existsSync(releaseDir(id, current.release)) ? servicePathOf(current) : undefined;
    if (service.build) {
      for (const cache of BUILD_CACHES) {
        if (previous) await cpInto("-a", join(previous, cache), join(servicePath, cache));
      }
      await userStep("BUILD_FAILED", service.build, servicePath, env("build"));
    }
    phase("build");

    const port = await launch(release, servicePath, spec, plan);
    phase("start");

    store.set({
      id, repo: spec.repo, ref: spec.ref, commit: spec.ref, host: spec.host, aliases: spec.aliases ?? [], service: spec.service,
      release, port, lockHash: hash, envHash: envHash(spec.env), startedAt: new Date().toISOString(),
    });
    try {
      await syncRoutes(expectRoute(spec.host, port));
    } catch (error) {
      if (current) store.set(current);
      else store.delete(id);
      await syncRoutes().catch(() => {});
      throw error;
    }
    phase("route");
  } catch (error) {
    await pm2.remove(release);
    removeRelease(id, release);
    if (!current) rmSync(join(config.paths.deployments, id), { recursive: true, force: true });
    throw error;
  } finally {
    if (pinned) inFlight.splice(inFlight.indexOf(pinned), 1);
  }

  if (current) {
    await pm2.remove(current.release);
    removeRelease(id, current.release);
  }
  pruneUnused();
  return statusOf(store.get(id)!, await pm2.list());
}

export function stop(id: string): Promise<void> {
  return lock.run(id, async () => {
    const current = find(id);
    await pm2.forget(current.release);
    store.set({ ...current, port: 0, stopped: true });
    await syncRoutes();
  });
}

export function restart(id: string): Promise<void> {
  return lock.run(id, async () => {
    const { release } = find(id);
    if (!(await pm2.list()).has(release)) {
      throw new AgentError(409, "NOT_RUNNING", `Deployment ${id} is not running: start it.`);
    }
    await pm2.restart(release);
  });
}

/** After a pod restart no process runs: its old port may now belong to another deployment. */
export async function forgetDeadPorts(): Promise<void> {
  const procs = await pm2.list();
  for (const r of store.all()) {
    if (r.port && procs.get(r.release) !== "online") store.set({ ...r, port: 0 });
  }
}

const GUARD_PAUSE_MS = 2000;
let nextGuard = 0;

/** A running app that keeps growing is killed alone, before Kubernetes kills the pod with every other one. */
export function guardMemory(): void {
  // A deploy watches the memory itself, and is the one to give up.
  if (deploying || Date.now() < nextGuard || !memoryNearLimit(0.95)) return;
  nextGuard = Date.now() + GUARD_PAUSE_MS;
  try {
    const releases = new Set(store.all().map((r) => r.release));
    const app = heaviest(new Map([...pm2.pids()].filter(([name]) => releases.has(name))), processes());
    if (!app) return;
    // PM2 starts it again.
    for (const pid of app.pids) process.kill(pid, "SIGKILL");
    console.error(`memory almost full: restarted ${app.name}`);
    pm2.note(app.name, "restarted: the service had almost no memory left, and this deployment used the most");
  } catch (error) {
    console.error("memory guard:", String(error));
  }
}

export function remove(id: string): Promise<void> {
  return lock.run(id, async () => {
    const current = store.get(id);
    if (!current) return;
    store.delete(id);
    await syncRoutes();
    await pm2.remove(current.release);
    removeRelease(id, current.release);
    rmSync(join(config.paths.deployments, id), { recursive: true, force: true });
    pruneUnused();
  });
}

export async function list(): Promise<DeploymentStatus[]> {
  const procs = await pm2.list();
  return store.all().map((r) => statusOf(r, procs));
}

export function find(id: string): Release {
  const release = store.get(id);
  if (!release) throw new AgentError(404, "DEPLOYMENT_NOT_FOUND", `Deployment '${id}' does not exist.`);
  return release;
}

/** `preparing`: the backend does not know how its deploy ended, so it is kept only if it did succeed. */
type Desired = Deployment & { id: string; stopped?: boolean; preparing?: boolean };

/** The service's desired deployments, the latest first, once both the backend and the git pod answer. */
async function desiredDeployments(): Promise<Desired[]> {
  const { backendUrl, gitUrl, projectId, secret, service } = config;
  for (let attempt = 1; ; attempt++) {
    const git = await fetch(`${gitUrl}/health`, { signal: AbortSignal.timeout(5000) }).catch(() => undefined);
    const response = git?.ok
      ? await fetch(`${backendUrl}/internal/projects/${projectId}/services/${service}/deployments`, {
          headers: { "x-devver-secret": secret! },
          signal: AbortSignal.timeout(30_000),
        }).catch(() => undefined)
      : undefined;
    const desired = response?.ok ? await response.json().catch(() => undefined) : undefined;
    if (desired) return desired as Desired[];
    if (attempt % 30 === 1) console.error("reconcile: backend or git pod unreachable, trying again");
    await Bun.sleep(10_000);
  }
}

const RETRY_MIN_MS = 60_000;
const RETRY_MAX_MS = 30 * 60_000;

/** Brings back what the backend wants, and tries again what failed until all of it runs. */
export async function reconcile(): Promise<void> {
  if (!config.backendUrl) return;
  // Taken first: a deploy that ends during the wait is not in the backend's answer yet.
  const atBoot = store.all();
  let failed: Set<string> | undefined;
  for (let wait = RETRY_MIN_MS; ; wait = Math.min(wait * 2, RETRY_MAX_MS)) {
    const desired = await desiredDeployments();
    const attempt = async (id: string, action: () => Promise<unknown>) => {
      try {
        await action();
        return true;
      } catch (error) {
        console.error(`reconcile of ${id} failed: ${toApiError(error).message}`);
        return false;
      }
    };
    if (!failed) {
      const ids = new Set(desired.map((d) => d.id));
      for (const r of atBoot.filter((r) => !ids.has(r.id))) await attempt(r.id, () => remove(r.id));
    }
    const todo: Desired[] = failed ? desired.filter((d) => failed!.has(d.id)) : desired;
    failed = new Set();
    for (const { id, stopped, preparing, ...spec } of todo) {
      if ((preparing || stopped) && !store.get(id)) continue;
      if (!(await attempt(id, () => (stopped ? stop(id) : deploy(id, spec))))) failed.add(id);
    }
    if (!failed.size) return;
    await Bun.sleep(wait);
  }
}
