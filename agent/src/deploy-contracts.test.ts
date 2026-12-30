import { expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { prunePackageCaches } from "./caches";
import { COMMIT_PATTERN, HOST_PATTERN, ID_PATTERN } from "./contract";
import { envHash, lockHash, pruneShared, serviceDir } from "./deploy";
import { routeList, routesMap, widgetConf } from "./nginx";
import { nearestDeployed } from "./git";
import { CpuCounter, render, samples } from "./metrics";
import { lockEntries, pruneStore, seedScript } from "./npm-store";
import { download } from "./release";
import { config } from "./config";
import { withRelease } from "./store";
import { trimLogs, wrapperScript } from "./pm2";
import { carriedEnv, run, userEnv } from "./utils/exec";
import { heaviest, isNearLimit } from "./utils/memory";
import { withDeadline } from "./utils/poll-until";
import { resolvePathWithin } from "./utils/validation";
import { resolveRuntime } from "./runtime";

test("user commands never see the agent's env", async () => {
  process.env.DEVVER_SECRET = "leak";
  expect(userEnv({ NODE_ENV: "x" })).not.toHaveProperty("DEVVER_SECRET");

  const env = userEnv({ PORT: "3000" });
  const start = await run(["/bin/sh", "-c", wrapperScript(`echo "it's $PORT"; env`, env)], {
    env: { ...carriedEnv(env), DEVVER_SECRET: "leak" },
  });
  expect(start.stdout).toContain("it's 3000");
  expect(start.stdout).not.toContain("DEVVER_SECRET");
});

test("a root process never sees the user's variables under their own names", async () => {
  const user = userEnv({ PATH: "/evil:/usr/bin:/bin", NODE_OPTIONS: "--require /evil.js", LD_PRELOAD: "/evil.so", "bad-name": "x" });
  const env = carriedEnv(user);
  expect(env.PATH).toBe(process.env.PATH!);
  expect(Object.keys(env).filter((name) => name !== "PATH" && !name.startsWith("DEVVER_ENV_"))).toEqual([]);

  const app = await run(["/bin/sh", "-c", wrapperScript(`echo "$PATH|$NODE_OPTIONS"`, userEnv({ PATH: user.PATH!, NODE_OPTIONS: "x y" }))], {
    env: carriedEnv(userEnv({ PATH: user.PATH!, NODE_OPTIONS: "x y" })),
  });
  expect(app.stdout).toBe("/evil:/usr/bin:/bin|x y\n");
});

test("the widget URL cannot break out of the nginx directive", () => {
  const conf = widgetConf(`https://cdn/x.js'; } location / { alias /app/data; } $host"`);
  // Exactly the 4 delimiting quotes of `sub_filter '</body>' '...'` remain.
  expect(conf.match(/'/g)).toHaveLength(4);
  expect(conf).not.toContain("$");
  expect(widgetConf("")).toBe("");
});

test("routes map one host per line", () => {
  expect(routesMap([{ host: "a--p.preview.dev", port: 4100 }])).toBe(
    "a--p.preview.dev 127.0.0.1:4100;\n",
  );
});

test("contract patterns accept backend ids and hosts, reject injection", () => {
  const re = (p: string) => new RegExp(p);
  expect(re(ID_PATTERN).test("app-main-web")).toBe(true);
  expect(re(ID_PATTERN).test("../x")).toBe(false);
  expect(re(HOST_PATTERN).test("app-main--65f0c0ffee00000000000abc.preview.devver.app")).toBe(true);
  expect(re(HOST_PATTERN).test("a b.dev")).toBe(false);
  expect(re(HOST_PATTERN).test("x.dev;}")).toBe(false);
  expect(re(COMMIT_PATTERN).test("a".repeat(40))).toBe(true);
  expect(re(COMMIT_PATTERN).test("--upload-pack=x")).toBe(false);
});

test("lock hash follows the lockfile, so unchanged deps are reused", () => {
  const dir = mkdtempSync(join(tmpdir(), "lock-"));
  writeFileSync(join(dir, "bun.lock"), "a");
  const before = lockHash(dir);
  expect(lockHash(dir)).toBe(before);
  writeFileSync(join(dir, "bun.lock"), "b");
  expect(lockHash(dir)).not.toBe(before);
  expect(lockHash(dir, "web")).not.toBe(lockHash(dir, "api"));
});

test("service.root stays inside the release", () => {
  expect(resolvePathWithin("/app/deployments/x/r", "web")).toBe("/app/deployments/x/r/web");
  expect(() => resolvePathWithin("/app/deployments/x/r", "../../y")).toThrow();
});

test("a symlink in the repo cannot move service.root out of it", () => {
  const dir = mkdtempSync(join(tmpdir(), "root-"));
  mkdirSync(join(dir, "apps/web"), { recursive: true });
  symlinkSync("apps/web", join(dir, "web"));
  symlinkSync(tmpdir(), join(dir, "out"));
  expect(serviceDir(dir, "web")).toBe(join(dir, "web"));
  expect(() => serviceDir(dir, "out")).toThrow("inside the repository");
});

test("an env change is a new deployment, key order is not", () => {
  expect(envHash({ A: "1", B: "2" })).toBe(envHash({ B: "2", A: "1" }));
  expect(envHash({ A: "1" })).not.toBe(envHash({ A: "2" }));
  expect(envHash(undefined)).toBe(envHash({}));
});

test("branches with the same lockfile share one dependency folder", () => {
  const branch = (name: string) => {
    const dir = mkdtempSync(join(tmpdir(), `${name}-`));
    writeFileSync(join(dir, "package-lock.json"), '{"react":"19.0.0"}');
    return dir;
  };
  expect(lockHash(branch("main"))).toBe(lockHash(branch("feat-x")));
});

test("pruning keeps hashes in use and folders still being published", () => {
  const root = mkdtempSync(join(tmpdir(), "caches-"));
  const used = "a".repeat(64), unused = "b".repeat(64), publishing = `${"c".repeat(64)}.tmp-x`;
  for (const name of [used, unused, publishing]) mkdirSync(join(root, "node_modules", name), { recursive: true });
  mkdirSync(join(root, "venvs", unused), { recursive: true });
  pruneShared(new Set([used]), root);
  expect(readdirSync(join(root, "node_modules")).sort()).toEqual([used, publishing].sort());
  expect(readdirSync(join(root, "venvs"))).toEqual([]);
});

test("only dependency changes alter the lock hash", () => {
  const project = (pkg: object, lock: object) => {
    const dir = mkdtempSync(join(tmpdir(), "deps-"));
    writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
    writeFileSync(join(dir, "package-lock.json"), JSON.stringify(lock));
    return lockHash(dir);
  };
  const lock = (version: string, ms = "2.1.3") => ({
    name: "app", version, lockfileVersion: 3,
    packages: { "": { name: "app", version, dependencies: { ms } }, "node_modules/ms": { version: ms } },
  });
  const base = project({ name: "app", version: "1.0.0", scripts: { start: "node ." }, dependencies: { ms: "2.1.3" } }, lock("1.0.0"));
  const scriptAndVersion = project({ name: "app", version: "1.1.0", scripts: { start: "node .", runX: "x" }, dependencies: { ms: "2.1.3" } }, lock("1.1.0"));
  const newDependency = project({ name: "app", version: "1.0.0", scripts: { start: "node ." }, dependencies: { ms: "2.1.2" } }, lock("1.0.0", "2.1.2"));
  expect(scriptAndVersion).toBe(base);
  expect(newDependency).not.toBe(base);
});

test("the npm store seeds lockfile packages by integrity and rejects paths that escape", () => {
  const dir = mkdtempSync(join(tmpdir(), "store-"));
  writeFileSync(join(dir, "package-lock.json"), JSON.stringify({
    lockfileVersion: 3,
    packages: {
      "": { name: "app" },
      "node_modules/@scope/tool": { integrity: "sha512-a", bin: { tool: "bin/tool.js", "../x": "y" } },
      "node_modules/@scope/tool/node_modules/dep": { integrity: "sha512-b" },
      "node_modules/../../etc": { integrity: "sha512-c" },
      "node_modules/evil": { integrity: "sha512-d", bin: { evil: "../../../etc/passwd" } },
      "node_modules/bundler": { integrity: "sha512-e" },
      "node_modules/bundler/node_modules/inner": { inBundle: true },
    },
  }));
  const entries = lockEntries(dir);
  expect(entries.map((e) => e.path)).toEqual([
    "node_modules/evil", "node_modules/@scope/tool", "node_modules/@scope/tool/node_modules/dep",
  ]);
  expect(entries.find((e) => e.path === "node_modules/evil")!.bins).toEqual([]);
  const script = seedScript("/r", "/s", entries);
  expect(script).toContain("ln -sfn '../@scope/tool/bin/tool.js' '/r/node_modules/.bin/tool'");
  expect(script).not.toContain("etc");
});

test("store packages linked from no release are pruned", () => {
  const root = mkdtempSync(join(tmpdir(), "caches-"));
  const store = join(root, "npm-store"), used = join(store, "a".repeat(64)), unused = join(store, "b".repeat(64));
  for (const pkg of [used, unused]) {
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "package.json"), "{}");
  }
  mkdirSync(join(root, "release"));
  linkSync(join(used, "package.json"), join(root, "release", "package.json"));
  pruneStore(store);
  expect(readdirSync(store)).toEqual(["a".repeat(64)]);
});

test("pnpm projects install with their own lockfile", () => {
  const dir = mkdtempSync(join(tmpdir(), "pnpm-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { start: "node ." } }));
  writeFileSync(join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  const plan = resolveRuntime(dir)!;
  expect(plan.id).toBe("node/pnpm");
  expect(plan.installCommand).toBe("pnpm install --frozen-lockfile");
  expect(plan.startCommand).toBe("pnpm run start");
});

test("the parent is the nearest deployed first-parent ancestor, never the commit itself", () => {
  const deployed = new Map([["a", "dep-a"], ["c", "dep-c"]]);
  expect(nearestDeployed(["d", "c", "b", "a"], deployed)).toBe("dep-c");
  expect(nearestDeployed(["c", "b", "a"], deployed)).toBe("dep-a");
  expect(nearestDeployed(["a"], deployed)).toBeNull();
  expect(nearestDeployed(["x", "y"], deployed)).toBeNull();
});

test("a branch URL is served by the deployment that last took it, and only by it", () => {
  const base = { repo: "r", ref: "x", commit: "c", service: {}, release: "x", startedAt: "" };
  let all = withRelease({}, { ...base, id: "d1", host: "d1--p.preview.x", aliases: ["main--api--p.preview.x"], port: 4001 });
  all = withRelease(all, { ...base, id: "d2", host: "d2--p.preview.x", aliases: ["main--api--p.preview.x"], port: 4002 });
  expect(all.d1!.aliases).toEqual([]);
  expect(routesMap(routeList(Object.values(all)))).toBe(
    "d1--p.preview.x 127.0.0.1:4001;\nd2--p.preview.x 127.0.0.1:4002;\nmain--api--p.preview.x 127.0.0.1:4002;\n",
  );
});

test("a build is stopped near the pod's limit, page cache excluded", () => {
  const stat = (file: number, shmem = 0) => `anon 1\nfile ${file}\nshmem ${shmem}\nslab_reclaimable 0\n`;
  expect(isNearLimit("1000", "990", stat(500))).toBe(false);
  expect(isNearLimit("1000", "990", stat(50))).toBe(true);
  // shmem counts in `file` but cannot be taken back.
  expect(isNearLimit("1000", "990", stat(500, 500))).toBe(true);
  expect(isNearLimit("max", "990", stat(0))).toBe(false);
});

test("a stopped deployment and a worker have no route", () => {
  expect(routeList([{ host: "a.x", aliases: ["main.x"], port: 0 }, { host: "b.x", port: 4001 }])).toEqual([
    { host: "b.x", port: 4001 },
  ]);
});

test("a command that never ends is killed, and its output is capped", async () => {
  const stuck = await run(["sh", "-c", "echo before; exec sleep 30"], { timeoutMs: 200 });
  expect([stuck.ok, stuck.timedOut, stuck.stdout]).toEqual([false, true, "before\n"]);
  const loud = await run(["sh", "-c", "yes | head -c 3000000; echo end"], { outputLimit: 1000 });
  expect(loud.ok && loud.stdout.length <= 2000 && loud.stdout.endsWith("end\n")).toBe(true);
});

test("a command that ends is not held by a process it leaves behind", async () => {
  const started = Date.now();
  expect((await run(["sh", "-c", "sleep 30 & echo ok"])).stdout).toBe("ok\n");
  expect(Date.now() - started).toBeLessThan(4000);
});

test("work that never settles fails at its deadline", async () => {
  await expect(withDeadline(new Promise(() => {}), 20, "late")).rejects.toThrow("late");
  expect(await withDeadline(Promise.resolve(1), 1000, "late")).toBe(1);
});

test("a download ends even if memory is collected meanwhile, and fails if it is cut", async () => {
  const half = new Uint8Array(60_000).fill(1);
  const git = Bun.serve({
    port: 0,
    fetch: (req) =>
      new Response(
        new ReadableStream({
          async start(controller) {
            controller.enqueue(half);
            await Bun.sleep(60);
            if (req.url.endsWith("/cut")) return controller.error(new Error("git archive failed"));
            controller.enqueue(new Uint8Array(1024));
            controller.close();
          },
        }),
      ),
  });
  const { gitUrl, secret } = config;
  Object.assign(config, { gitUrl: `http://127.0.0.1:${git.port}`, secret: "s" });
  const collect = setInterval(() => Bun.gc(true), 10);
  try {
    const tar = join(mkdtempSync(join(tmpdir(), "download-")), "code.tar");
    await withDeadline(download("web", "abc", tar), 3000, "late");
    expect(readFileSync(tar).length).toBe(61_024);
    await expect(withDeadline(download("web", "cut", tar), 3000, "late")).rejects.toThrow("incomplete");
  } finally {
    clearInterval(collect);
    Object.assign(config, { gitUrl, secret });
    git.stop(true);
  }
});

const proc = (pid: number, parent: number, memory: number, cpuSeconds = 0, uid = 10001) => ({
  pid, parent, memory, cpuSeconds, uid, startedAt: 1000 + pid,
});

test("the app to restart is the heaviest with its children", () => {
  const roots = new Map([["small", 10], ["big", 20]]);
  const all = [proc(10, 1, 50), proc(20, 1, 1), proc(21, 20, 1), proc(22, 21, 90), proc(99, 1, 500)];
  expect(heaviest(roots, all)).toEqual({ name: "big", pids: [20, 21, 22] });
  expect(heaviest(new Map(), [])).toBeUndefined();
});

test("metrics split the pod by deployment, ours apart, and a counter never goes down", () => {
  const release = (id: string, more = {}) => ({
    id, repo: "r", ref: "c", commit: "c", host: `${id}.x`, service: {}, release: `${id}.1`, port: 1, startedAt: "", ...more,
  });
  const releases = [
    release("d1", { aliases: ["main.x"] }),
    release("dead", { aliases: ["feat.x"] }),
    release("off", { aliases: ["old.x"], stopped: true }),
  ];
  const pids = new Map([["d1.1", 10], ["nginx", 5]]);
  const counter = new CpuCounter();
  const at = (all: ReturnType<typeof proc>[]) => render(samples(releases, pids, all, counter)).split("\n");
  const first = at([proc(5, 1, 7, 1, 0), proc(10, 1, 100, 2), proc(11, 10, 50, 3)]);
  expect(first).toContain("devver_agent_memory_bytes 7");
  expect(first).toContain('devver_deployment_memory_bytes{deployment="d1"} 150');
  expect(first).toContain('devver_deployment_cpu_seconds_total{deployment="d1"} 5');
  expect(first).toContain('devver_branch_up{host="main.x"} 1');
  expect(first).toContain('devver_branch_up{host="feat.x"} 0');
  expect(first).toContain('devver_branch_stopped{host="old.x"} 1');
  expect(first.join()).not.toContain('"off"');
  const second = at([proc(5, 1, 7, 1, 0), proc(10, 1, 100, 4)]);
  expect(second).toContain('devver_deployment_cpu_seconds_total{deployment="d1"} 7');
});

test("a big log keeps its last lines", () => {
  const dir = mkdtempSync(join(tmpdir(), "logs-"));
  writeFileSync(join(dir, "big.log"), "line one\nline two\nline three\n");
  writeFileSync(join(dir, "small.log"), "short\n");
  trimLogs(dir, 20, 15);
  expect(readFileSync(join(dir, "big.log"), "utf8")).toBe("line three\n");
  expect(readFileSync(join(dir, "small.log"), "utf8")).toBe("short\n");
});

test("package caches above the limit are emptied, never during an install", async () => {
  const root = mkdtempSync(join(tmpdir(), "caches-"));
  for (const name of ["npm", "node_modules"]) {
    mkdirSync(join(root, name));
    writeFileSync(join(root, name, "file"), "x".repeat(100_000));
  }
  await prunePackageCaches(() => false, root, 10);
  await prunePackageCaches(() => true, root, 10_000);
  expect(readdirSync(join(root, "npm"))).toEqual(["file"]);
  await prunePackageCaches(() => true, root, 10);
  expect(readdirSync(root).sort()).toEqual(["node_modules", "npm"]);
  expect(readdirSync(join(root, "npm"))).toEqual([]);
  expect(readdirSync(join(root, "node_modules"))).toEqual(["file"]);
});
