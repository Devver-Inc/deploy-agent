import { rmSync } from "fs";
import { join } from "path";
import { config } from "./config";
import { AgentError, toApiError } from "./errors";
import { run } from "./utils/exec";
import { withDeadline } from "./utils/poll-until";
import type { ApiError } from "./contract";

const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;

export const releaseDir = (id: string, release: string) => join(config.paths.deployments, id, release);

async function download(repo: string, commit: string, tar: string): Promise<void> {
  const response = await fetch(`${config.gitUrl}/repos/${repo}/archive/${commit}`, {
    headers: { "x-devver-secret": config.secret! },
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok) {
    const error = (await response.json().catch(() => undefined)) as ApiError | undefined;
    throw new AgentError(response.status, error?.code ?? "GIT_FAILED", error?.message ?? response.statusText);
  }
  // Through a file: a stream cut halfway fails here instead of unpacking half of the code.
  await Bun.write(tar, response);
}

/** Unpacks the commit, taken from the project's git pod, into a new release directory. */
export async function addRelease(repo: string, id: string, release: string, commit: string): Promise<string> {
  const dir = releaseDir(id, release);
  const tar = `${dir}.tar`;
  try {
    await run(["mkdir", "-p", dir], { user: "deploy", timeoutMs: 30_000 });
    await withDeadline(download(repo, commit, tar), DOWNLOAD_TIMEOUT_MS, "the download timed out");
    const unpacked = await run(["tar", "-xf", tar, "-C", dir], { user: "deploy" });
    if (!unpacked.ok) throw new Error(unpacked.stderr);
    return dir;
  } catch (error) {
    removeRelease(id, release);
    if (error instanceof AgentError) throw error;
    throw new AgentError(502, "GIT_UNREACHABLE", `Could not get the code from the git pod: ${toApiError(error).message}`);
  } finally {
    rmSync(tar, { force: true });
  }
}

export function removeRelease(id: string, release: string): void {
  rmSync(releaseDir(id, release), { recursive: true, force: true });
}
