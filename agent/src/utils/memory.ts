import { readdirSync, readFileSync } from "fs";

const CGROUP = "/sys/fs/cgroup";

// The kernel takes the page cache back by itself, so it does not count.
export function isNearLimit(max: string, current: string, stat: string, share = 0.9): boolean {
  const limit = Number(max);
  if (!Number.isFinite(limit)) return false;
  const field = (name: string) => Number(stat.match(new RegExp(`^${name} (\\d+)$`, "m"))?.[1] ?? 0);
  const cache = field("file") - field("shmem") + field("slab_reclaimable");
  return Number(current) - cache > limit * share;
}

/** Kubernetes kills the whole pod at its limit, every running deployment included. */
export function memoryNearLimit(share?: number): boolean {
  try {
    const read = (file: string) => readFileSync(`${CGROUP}/${file}`, "utf8").trim();
    return isNearLimit(read("memory.max"), read("memory.current"), read("memory.stat"), share);
  } catch {
    return false;
  }
}

export interface Process {
  pid: number;
  parent: number;
  uid: number;
  /** Bytes of its own: pages shared with other processes, like node's binary, are left out. */
  memory: number;
  cpuSeconds: number;
  startedAt: number;
}

/** The process and its descendants. */
export function tree(pid: number, processes: Process[]): Process[] {
  return processes.flatMap((p) => (p.pid === pid ? [p] : p.parent === pid ? tree(p.pid, processes) : []));
}

export const sumOf = (processes: Process[], field: "memory" | "cpuSeconds") =>
  processes.reduce((sum, p) => sum + p[field], 0);

/** The root whose process and descendants hold the most memory, with all their pids. */
export function heaviest(
  roots: Map<string, number>,
  processes: Process[],
): { name: string; pids: number[] } | undefined {
  return [...roots]
    .map(([name, pid]) => ({ name, found: tree(pid, processes) }))
    .filter(({ found }) => found.length)
    .sort((a, b) => sumOf(b.found, "memory") - sumOf(a.found, "memory"))
    .map(({ name, found }) => ({ name, pids: found.map((p) => p.pid) }))[0];
}

// Linux reports process times in 1/100 s, whatever the kernel's own clock.
const TICKS = 100;

export function processes(): Process[] {
  const bootedAt = Number(/^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1]);
  return readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .flatMap((name) => {
      try {
        // The command, between parentheses, may contain spaces.
        const fields = readFileSync(`/proc/${name}/stat`, "utf8").replace(/^.*\) /s, "").split(" ").map(Number);
        const status = readFileSync(`/proc/${name}/status`, "utf8");
        const value = (field: string) => Number(new RegExp(`^${field}:\\s+(\\d+)`, "m").exec(status)?.[1] ?? 0);
        return [{
          pid: Number(name),
          parent: fields[1]!,
          uid: value("Uid"),
          memory: (value("RssAnon") + value("RssShmem")) * 1024,
          cpuSeconds: (fields[11]! + fields[12]!) / TICKS,
          startedAt: bootedAt + fields[19]! / TICKS,
        }];
      } catch {
        return [];
      }
    });
}
