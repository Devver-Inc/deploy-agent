import { readFileSync } from "fs";

const CGROUP = "/sys/fs/cgroup";

// The kernel takes the page cache back by itself, so it does not count.
export function isNearLimit(max: string, current: string, stat: string): boolean {
  const limit = Number(max);
  if (!Number.isFinite(limit)) return false;
  const field = (name: string) => Number(stat.match(new RegExp(`^${name} (\\d+)$`, "m"))?.[1] ?? 0);
  const cache = field("file") - field("shmem") + field("slab_reclaimable");
  return Number(current) - cache > limit * 0.9;
}

/** Kubernetes kills the whole pod at its limit, every running deployment included. */
export function memoryNearLimit(): boolean {
  try {
    const read = (file: string) => readFileSync(`${CGROUP}/${file}`, "utf8").trim();
    return isNearLimit(read("memory.max"), read("memory.current"), read("memory.stat"));
  } catch {
    return false;
  }
}
