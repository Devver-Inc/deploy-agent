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
  memory: number;
}

/** The root whose process and descendants hold the most memory, with all their pids. */
export function heaviest(
  roots: Map<string, number>,
  processes: Process[],
): { name: string; pids: number[] } | undefined {
  const tree = (pid: number): Process[] =>
    processes.flatMap((p) => (p.pid === pid ? [p] : p.parent === pid ? tree(p.pid) : []));
  return [...roots]
    .map(([name, pid]) => {
      const found = tree(pid);
      return { name, pids: found.map((p) => p.pid), memory: found.reduce((sum, p) => sum + p.memory, 0) };
    })
    .filter(({ pids }) => pids.length)
    .sort((a, b) => b.memory - a.memory)
    .map(({ name, pids }) => ({ name, pids }))[0];
}

export function processes(): Process[] {
  return readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .flatMap((name) => {
      try {
        // The command, between parentheses, may contain spaces.
        const fields = readFileSync(`/proc/${name}/stat`, "utf8").replace(/^.*\) /s, "").split(" ");
        return [{ pid: Number(name), parent: Number(fields[1]), memory: Number(fields[21]) }];
      } catch {
        return [];
      }
    });
}
