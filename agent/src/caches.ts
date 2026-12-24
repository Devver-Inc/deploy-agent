import { chownSync, existsSync, mkdirSync, readdirSync, renameSync, statSync } from "fs";
import { join } from "path";
import { config } from "./config";
import { run } from "./utils/exec";

// Downloads only: nothing that runs reads them, the next install fetches what it needs.
const PACKAGE_CACHES = ["npm", "pnpm", "bun", "pip", "gem", "go"];
const LIMIT_KB = 1.5 * 1024 * 1024;
const TRASH = ".trash-";

/** The package managers never empty their caches, and the volume cannot grow. `idle`: no install is running. */
export async function prunePackageCaches(
  idle: () => boolean,
  root = config.paths.caches,
  limitKb = LIMIT_KB,
): Promise<void> {
  const dirs = PACKAGE_CACHES.map((name) => join(root, name)).filter((dir) => existsSync(dir));
  if (!dirs.length) return;
  const { stdout } = await run(["du", "-sk", ...dirs]);
  const usedKb = stdout.split("\n").reduce((sum, line) => sum + (Number.parseInt(line, 10) || 0), 0);
  if (usedKb > limitKb && idle()) {
    for (const dir of dirs) {
      const { uid, gid } = statSync(dir);
      renameSync(dir, join(root, `${TRASH}${Date.now().toString(36)}-${dir.split("/").pop()}`));
      mkdirSync(dir);
      chownSync(dir, uid, gid);
    }
  }
  const trash = readdirSync(root).filter((name) => name.startsWith(TRASH)).map((name) => join(root, name));
  if (trash.length) await run(["rm", "-rf", ...trash]);
}
