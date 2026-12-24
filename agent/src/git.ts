import { existsSync, writeFileSync } from "fs";
import { join } from "path";
import { config } from "./config";
import { run, runOrThrow } from "./utils/exec";
import { AgentError } from "./errors";

export const repoPath = (repo: string) => join(config.paths.repos, `${repo}.git`);

export async function createRepo(repo: string): Promise<void> {
  const path = repoPath(repo);
  if (existsSync(path)) return;
  await runOrThrow(["git", "init", "--bare", "--quiet", path]);
  // A service gets the commit as it was pushed: the user's own archive attributes must not drop files.
  writeFileSync(join(path, "info", "attributes"), "* -export-ignore -export-subst\n");
  await runOrThrow(["chown", "-R", "git:git", path]);
}

async function assertCommit(repo: string, commit: string): Promise<void> {
  if (!existsSync(repoPath(repo))) {
    throw new AgentError(404, "REPO_NOT_FOUND", `Repo '${repo}' does not exist.`);
  }
  const result = await run(["git", "-C", repoPath(repo), "cat-file", "-e", `${commit}^{commit}`]);
  if (!result.ok) throw new AgentError(404, "REF_NOT_FOUND", `'${commit}' was not pushed to '${repo}'.`);
}

/** The commit's files as a tar stream; it breaks off, instead of ending, if git fails midway. */
export async function archive(repo: string, commit: string): Promise<ReadableStream<Uint8Array>> {
  await assertCommit(repo, commit);
  const proc = Bun.spawn(["git", "-C", repoPath(repo), "archive", "--format=tar", commit], {
    stdout: "pipe",
    stderr: "inherit",
  });
  return proc.stdout.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      async flush(controller) {
        if ((await proc.exited) !== 0) controller.error(new Error("git archive failed"));
      },
    }),
  );
}

// Writes into the bare repo run as its owner, so later pushes can still rewrite it.
const asOwner = (repo: string, args: string[]) => run(["git", "-C", repoPath(repo), ...args], { user: "git" });

/** The nearest deployed commit on `commit`'s first-parent history, excluding `commit` itself. */
export function nearestDeployed(history: string[], deployed: Map<string, string>): string | null {
  for (const ancestor of history.slice(1)) {
    const id = deployed.get(ancestor);
    if (id) return id;
  }
  return null;
}

export async function firstParentHistory(repo: string, commit: string): Promise<string[]> {
  await assertCommit(repo, commit);
  const result = await run(["git", "-C", repoPath(repo), "rev-list", "--first-parent", commit]);
  if (!result.ok) throw new AgentError(422, "GIT_FAILED", "Could not read the commit history.");
  return result.stdout.split("\n").filter(Boolean);
}

export async function mergeCommits(repo: string, first: string, second: string): Promise<string> {
  await assertCommit(repo, first);
  await assertCommit(repo, second);
  if (!(await asOwner(repo, ["merge-base", first, second])).ok) {
    throw new AgentError(409, "UNRELATED_HISTORIES", "The two revisions share no history.");
  }
  const tree = await asOwner(repo, ["merge-tree", "--write-tree", "--name-only", first, second]);
  if (!tree.ok) {
    const conflicts = tree.stdout.split("\n\n")[0]!.split("\n").slice(1).join("\n");
    throw new AgentError(409, "MERGE_CONFLICT", "Merge conflicts prevent combining these revisions.", conflicts);
  }
  const commit = await asOwner(repo, [
    "-c", "user.name=Devver", "-c", "user.email=devver@localhost",
    "commit-tree", tree.stdout.trim(), "-p", first, "-p", second, "-m", "Merge Devver deployments",
  ]);
  if (!commit.ok) throw new AgentError(422, "GIT_FAILED", "Git could not write the merge commit.", commit.stderr);
  return commit.stdout.trim();
}
