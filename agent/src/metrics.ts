import * as pm2 from "./pm2";
import { store, type Release } from "./store";
import { run } from "./utils/exec";
import { processes, sumOf, tree, type Process } from "./utils/memory";

// The user's commands and apps all run as `deploy` (Dockerfile); the rest of the pod is ours.
const DEPLOY_UID = 10001;

/** A counter must never go down, even when one of its processes ends. */
export class CpuCounter {
  private totals = new Map<string, number>();
  private seen = new Map<string, number>();

  /** Each group's CPU seconds since the agent started. */
  add(groups: Map<string, Process[]>): Map<string, number> {
    const seen = new Map<string, number>();
    const totals = new Map<string, number>();
    for (const [group, members] of groups) {
      let total = this.totals.get(group) ?? 0;
      for (const p of members) {
        const key = `${p.pid}:${p.startedAt}`;
        total += Math.max(0, p.cpuSeconds - (this.seen.get(key) ?? 0));
        seen.set(key, p.cpuSeconds);
      }
      totals.set(group, total);
    }
    this.seen = seen;
    this.totals = totals;
    return totals;
  }
}

type Sample = [name: string, labels: Record<string, string>, value: number];

export function samples(
  releases: Release[],
  pids: Map<string, number>,
  all: Process[],
  counter: CpuCounter,
): Sample[] {
  const byId = new Map(releases.map((r) => [r.id, tree(pids.get(r.release) ?? -1, all)]));
  const platform = all.filter((p) => p.uid !== DEPLOY_UID);
  const cpu = counter.add(new Map([...byId, ["", platform]]));
  return [
    ["devver_agent_memory_bytes", {}, sumOf(platform, "memory")],
    ["devver_agent_cpu_seconds_total", {}, cpu.get("")!],
    ...releases.flatMap((r): Sample[] => {
      const found = byId.get(r.id)!;
      const labels = { deployment: r.id };
      const hosts = (r.aliases ?? []).map((host) => ({ host }));
      if (r.stopped) return hosts.map((host) => ["devver_branch_stopped", host, 1]);
      const up = found.length ? 1 : 0;
      return [
        ["devver_deployment_up", labels, up],
        ["devver_deployment_memory_bytes", labels, sumOf(found, "memory")],
        ["devver_deployment_cpu_seconds_total", labels, cpu.get(r.id)!],
        ...(up ? [["devver_deployment_start_time_seconds", labels, Math.min(...found.map((p) => p.startedAt))] as Sample] : []),
        ...hosts.map((host): Sample => ["devver_branch_up", host, up]),
      ];
    }),
  ];
}

export const render = (list: Sample[]): string =>
  list
    .map(([name, labels, value]) => {
      const text = Object.entries(labels).map(([key, v]) => `${key}="${v}"`).join(",");
      return `${name}${text && `{${text}}`} ${value}\n`;
    })
    .join("");

const counter = new CpuCounter();
let diskBytes: number | undefined;

/** Not at each scrape: it reads the whole volume. */
export async function measureDisk(): Promise<void> {
  const { ok, stdout } = await run(["du", "-sk", "/app"]);
  if (ok) diskBytes = Number.parseInt(stdout, 10) * 1024;
}

export const metrics = (): string =>
  render([
    ...samples(store.all(), pm2.pids(), processes(), counter),
    ...(diskBytes === undefined ? [] : [["devver_service_disk_bytes", {}, diskBytes] as Sample]),
  ]);
