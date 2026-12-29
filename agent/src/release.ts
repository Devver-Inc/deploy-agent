import { createWriteStream, rmSync } from "fs";
import { join } from "path";
import { pipeline } from "stream/promises";
import { config } from "./config";
import { AgentError, toApiError } from "./errors";
import { run } from "./utils/exec";
import { withDeadline } from "./utils/poll-until";
import type { ApiError } from "./contract";

const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;

export const releaseDir = (id: string, release: string) => join(config.paths.deployments, id, release);

export async function download(repo: string, commit: string, tar: string): Promise<void> {
  const response = await fetch(`${config.gitUrl}/repos/${repo}/archive/${commit}`, {
    headers: { "x-devver-secret": config.secret! },
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok) {
    const error = (await response.json().catch(() => undefined)) as ApiError | undefined;
    throw new AgentError(response.status, error?.code ?? "GIT_FAILED", error?.message ?? response.statusText);
  }
  // Not Bun.write(tar, response): it never ends if the response is garbage collected meanwhile (oven-sh/bun#40278).
  await pipeline(response.body!, createWriteStream(tar));
  // If git fails midway, Bun ends the response as if it were whole. A tar ends with 1024 zero bytes.
  const file = Bun.file(tar);
  // A negative slice would read the start of the file.
  const end = await file.slice(Math.max(0, file.size - 1024)).bytes();
  if (end.length < 1024 || end.some((byte) => byte !== 0)) throw new Error("the code arrived incomplete");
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
