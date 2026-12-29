import { rmSync } from "fs";
import { join } from "path";
import { config } from "./config";
import { AgentError, toApiError } from "./errors";
import { run } from "./utils/exec";
import { withDeadline } from "./utils/poll-until";
import type { ApiError } from "./contract";

// A download sometimes hangs without an error, and a new one works. The second gets the time a big repository needs.
const DOWNLOAD_TIMEOUTS_MS: [number, number] = [30_000, 5 * 60_000];

export const releaseDir = (id: string, release: string) => join(config.paths.deployments, id, release);

async function download(repo: string, commit: string, tar: string, timeoutMs: number): Promise<void> {
  const response = await fetch(`${config.gitUrl}/repos/${repo}/archive/${commit}`, {
    headers: { "x-devver-secret": config.secret! },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    const error = (await response.json().catch(() => undefined)) as ApiError | undefined;
    throw new AgentError(response.status, error?.code ?? "GIT_FAILED", error?.message ?? response.statusText);
  }
  // Through a file: a stream cut halfway fails here instead of unpacking half of the code.
  await Bun.write(tar, response);
}

/** Returns the archive's path. The retry has its own file: a late write of the first try cannot damage it. */
export async function downloadWithRetry(
  repo: string,
  commit: string,
  dir: string,
  [first, second] = DOWNLOAD_TIMEOUTS_MS,
): Promise<string> {
  const attempt = async (tar: string, ms: number) => {
    await withDeadline(download(repo, commit, tar, ms), ms, "the download timed out");
    return tar;
  };
  try {
    return await attempt(`${dir}.tar`, first);
  } catch (error) {
    // The git pod answered: asking again gives the same error.
    if (error instanceof AgentError) throw error;
    console.error(`${commit}: ${toApiError(error).message}, downloading again`);
    return attempt(`${dir}.retry.tar`, second);
  }
}

/** Unpacks the commit, taken from the project's git pod, into a new release directory. */
export async function addRelease(repo: string, id: string, release: string, commit: string): Promise<string> {
  const dir = releaseDir(id, release);
  try {
    await run(["mkdir", "-p", dir], { user: "deploy", timeoutMs: 30_000 });
    const tar = await downloadWithRetry(repo, commit, dir);
    const unpacked = await run(["tar", "-xf", tar, "-C", dir], { user: "deploy" });
    if (!unpacked.ok) throw new Error(unpacked.stderr);
    return dir;
  } catch (error) {
    removeRelease(id, release);
    if (error instanceof AgentError) throw error;
    throw new AgentError(502, "GIT_UNREACHABLE", `Could not get the code from the git pod: ${toApiError(error).message}`);
  } finally {
    for (const tar of [`${dir}.tar`, `${dir}.retry.tar`]) rmSync(tar, { force: true });
  }
}

export function removeRelease(id: string, release: string): void {
  rmSync(releaseDir(id, release), { recursive: true, force: true });
}
