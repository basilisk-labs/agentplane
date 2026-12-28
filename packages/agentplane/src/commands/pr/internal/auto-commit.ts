import { readPublicationHead } from "../head-publication.js";
import { readStableRegularTextNoFollow } from "../../../shared/stable-file.js";
import type { GitHostIdentity, RecordedGitHostIdentity } from "./git-host-identity.js";
import { createHash } from "node:crypto";
import path from "node:path";

import { buildTaskArtifactRefreshCommitSubject } from "@agentplaneorg/core/commit";

import { appendDcoSignoff } from "../../guard/impl/dco.js";
import { buildGitCommitEnv, resolveCanonicalGitIdentity } from "../../guard/impl/env.js";
import { toGitPath, gitEnv, gitProofEnv } from "@agentplaneorg/core/git";
import { execFileAsync } from "@agentplaneorg/core/process";
import { resolveGitCommitTimeoutMs } from "../../shared/git-timeouts.js";
import { gitCurrentBranch } from "../../shared/git-ops.js";
import type { CommandContext } from "../../shared/task-backend.js";

const publicationDigest = (text: string) => createHash("sha256").update(text).digest("hex");

type TaskPrArtifactCommitStrategy = "auto" | "commit";

function taskPrDirPrefix(workflowDir: string, taskId: string): string {
  return `${toGitPath(path.join(workflowDir, taskId, "pr"))}/`;
}

function taskReadmePath(workflowDir: string, taskId: string): string {
  return toGitPath(path.join(workflowDir, taskId, "README.md"));
}

function isTaskPacketPath(opts: { workflowDir: string; taskId: string; relPath: string }): boolean {
  const normalized = toGitPath(opts.relPath);
  return (
    normalized === taskReadmePath(opts.workflowDir, opts.taskId) ||
    normalized.startsWith(taskPrDirPrefix(opts.workflowDir, opts.taskId))
  );
}

function isAnyTaskPacketPath(opts: {
  workflowDir: string;
  taskIds: readonly string[];
  relPath: string;
}): boolean {
  return opts.taskIds.some((taskId) =>
    isTaskPacketPath({
      workflowDir: opts.workflowDir,
      taskId,
      relPath: opts.relPath,
    }),
  );
}

async function readCachedPaths(gitRoot: string): Promise<string[]> {
  const { stdout } = await execFileAsync("git", ["diff", "--cached", "--name-only", "--relative"], {
    cwd: gitRoot,
    env: gitEnv(),
  });
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export async function maybeAutoCommitTaskPrArtifacts(opts: {
  ctx: CommandContext;
  taskId: string;
  relatedTaskIds?: string[];
  branch: string;
  baseBranch?: string | null;
  strategy?: TaskPrArtifactCommitStrategy;
  returnHead?: boolean;
}): Promise<boolean | string> {
  if (opts.ctx.config.workflow_mode !== "branch_pr") return false;

  const branchText = await gitCurrentBranch(opts.ctx.resolvedProject.gitRoot);
  const currentBranch = branchText.trim();
  if (!currentBranch || currentBranch !== opts.branch.trim()) return false;

  const changedPaths = await opts.ctx.git.statusChangedPaths();
  const artifactTaskIds = [opts.taskId, ...(opts.relatedTaskIds ?? [])];
  const taskPacketPaths = changedPaths.filter((relPath) =>
    isAnyTaskPacketPath({
      workflowDir: opts.ctx.config.paths.workflow_dir,
      taskIds: artifactTaskIds,
      relPath,
    }),
  );
  if (taskPacketPaths.length === 0) return false;

  const cachedPaths = await readCachedPaths(opts.ctx.resolvedProject.gitRoot);
  if (
    cachedPaths.some(
      (relPath) =>
        !isAnyTaskPacketPath({
          workflowDir: opts.ctx.config.paths.workflow_dir,
          taskIds: artifactTaskIds,
          relPath,
        }),
    )
  ) {
    return false;
  }

  await opts.ctx.git.stage(taskPacketPaths);
  const prepared = await execFileAsync("git", ["write-tree"], {
    cwd: opts.ctx.resolvedProject.gitRoot,
    env: gitEnv(),
  });
  const env = buildGitCommitEnv({
    taskId: opts.taskId,
    allowTasks: true,
    allowBase: false,
    allowPolicy: false,
    allowConfig: false,
    allowHooks: false,
    allowCI: false,
    gitIdentity: await resolveCanonicalGitIdentity(),
  });
  const timeoutMs = resolveGitCommitTimeoutMs();
  // Artifact refreshes may follow publication. Always preserve the existing HEAD;
  // commit subjects and local tracking refs cannot prove that it is unpublished.
  await opts.ctx.git.commit({
    message: buildTaskArtifactRefreshCommitSubject({ taskId: opts.taskId }),
    body: appendDcoSignoff({ config: opts.ctx.config }),
    env,
    timeoutMs,
    skipHooks: false,
  });
  const committed = await execFileAsync(
    "git",
    ["show", "-s", "--no-show-signature", "--format=%T%n%H", "HEAD"],
    {
      cwd: opts.ctx.resolvedProject.gitRoot,
      env: gitProofEnv(),
    },
  );
  const [tree, head] = committed.stdout.trim().split("\n");
  if (tree !== prepared.stdout.trim() || (opts.returnHead && !head))
    throw new Error("Artifact commit changed the prepared tree");
  opts.ctx.git.invalidateStatus();
  return opts.returnHead ? head! : true;
}

export type PrPublicationPayload = {
  identity: GitHostIdentity;
  branch: string;
  baseBranch: string | null;
  title: string;
  body: string;
};

export type PrPublicationCheck = (
  published: boolean,
  payload?: PrPublicationPayload,
) => Promise<void>;

export type ReviewedGitPublication = Readonly<{
  head: string;
  ref: string;
  fetch: string;
  push: string;
  provider?: Readonly<RecordedGitHostIdentity>;
}>;

export async function preparePrPublication(opts: {
  gitRoot: string;
  branch: string;
  expectedHead?: string;
  previous?: ReviewedGitPublication;
  artifactDirectory?: string;
  provider?: RecordedGitHostIdentity | null;
  baseBranch?: string | null;
}): Promise<PrPublicationCheck & { readonly reviewed: ReviewedGitPublication }> {
  const raw = async (args: string[]) => {
    const result = await execFileAsync("git", args, { cwd: opts.gitRoot, env: gitProofEnv() });
    return result.stdout;
  };
  const line = async (args: string[]) => {
    const output = await raw(args);
    const value = output.replace(/\n$/, "");
    if (value.length === 0 || value !== value.trim() || /[\r\n\0]/.test(value))
      throw new Error("Ambiguous publication binding");
    return value;
  };
  const head = await line(["rev-parse", "HEAD"]);
  if (opts.expectedHead && head !== opts.expectedHead)
    throw new Error("Publication payload changed");
  const ref = `refs/heads/${opts.branch}`;
  await raw(["check-ref-format", ref]);
  let remote = "origin";
  try {
    remote = await line(["config", "--get", `branch.${opts.branch}.remote`]);
  } catch (error) {
    if ((error as { code?: number } | null)?.code !== 1) throw error;
  }
  const fetchUrl = await line(["remote", "get-url", "--all", remote]);
  const target = await line(["remote", "get-url", "--push", "--all", remote]);
  const provider =
    opts.previous?.provider ?? (opts.provider ? Object.freeze({ ...opts.provider }) : undefined);
  const reviewed = Object.freeze({
    head,
    ref,
    fetch: fetchUrl,
    push: target,
    ...(provider ? { provider } : {}),
  });
  if (
    opts.previous &&
    (opts.previous.ref !== ref || opts.previous.fetch !== fetchUrl || opts.previous.push !== target)
  )
    throw new Error("Publication destination changed");
  if (
    opts.previous &&
    (await line(["rev-list", "--parents", "-n", "1", head])) !== `${head} ${opts.previous.head}`
  )
    throw new Error("Publication parent changed");
  const local = async () => {
    if ((await line(["rev-parse", "HEAD"])) !== head)
      throw new Error("Publication payload changed");
    for (const [key, expected] of [
      ["remote", remote],
      ["merge", ref],
    ]) {
      try {
        if ((await line(["config", "--get", `branch.${opts.branch}.${key}`])) !== expected)
          throw new Error("Publication upstream changed");
      } catch (error) {
        if ((error as { code?: number } | null)?.code !== 1) throw error;
      }
    }
    if ((await line(["symbolic-ref", "HEAD"])) !== ref)
      throw new Error("Publication branch changed");
    if (await raw(["diff", "--cached", "--name-only", "-z"]))
      throw new Error("Publication index is not empty");
    if (await raw(["diff", "--name-only", "-z"]))
      throw new Error("Publication tracked payload is dirty");
    const config = await raw(["config", "--null", "--list"]);
    return publicationDigest(
      JSON.stringify([
        await raw(["rev-parse", "HEAD", "HEAD^{tree}"]),
        await raw(["rev-list", "--objects", "HEAD"]),
        config
          .split("\0")
          .filter(
            (entry) =>
              !entry.startsWith(`branch.${opts.branch}.remote\n`) &&
              !entry.startsWith(`branch.${opts.branch}.merge\n`),
          )
          .join("\0"),
      ]),
    );
  };
  const preparedArtifacts = opts.artifactDirectory
    ? {
        title: await readStableRegularTextNoFollow(
          path.join(opts.artifactDirectory, "github-title.txt"),
          "prepared publication title",
        ),
        body: await readStableRegularTextNoFollow(
          path.join(opts.artifactDirectory, "github-body.md"),
          "prepared publication body",
        ),
      }
    : null;
  const binding = await local();
  const observe = () => readPublicationHead(opts.gitRoot, target, ref);
  const before = await observe();
  const check: PrPublicationCheck = async (published, payload) => {
    if (
      payload &&
      (payload.branch !== opts.branch ||
        (opts.baseBranch !== undefined && payload.baseBranch !== opts.baseBranch))
    )
      throw new Error("Publication provider branch changed");
    if (
      payload &&
      provider &&
      (payload.identity.provider !== provider.kind ||
        payload.identity.hostname !== provider.hostname ||
        payload.identity.targetProject !== provider.target_project ||
        payload.identity.sourceProject !== provider.source_project ||
        payload.identity.remote !== provider.remote)
    )
      throw new Error("Publication provider destination changed");
    if (
      payload &&
      preparedArtifacts &&
      (preparedArtifacts.title !== `${payload.title}\n` || preparedArtifacts.body !== payload.body)
    )
      throw new Error("Publication provider payload changed");
    if (
      payload &&
      (payload.identity.remote !== remote ||
        payload.identity.sourceUrl !== target ||
        payload.identity.targetUrl !== fetchUrl)
    )
      throw new Error("Publication destination changed");
    if (
      (await local()) !== binding ||
      (await line(["remote", "get-url", "--all", remote])) !== fetchUrl ||
      (await line(["remote", "get-url", "--push", "--all", remote])) !== target
    )
      throw new Error("Publication payload changed");
    if ((await observe()) !== (published ? head : before))
      throw new Error("Publication remote head changed");
    if ((await local()) !== binding) throw new Error("Publication payload changed");
  };
  return Object.freeze(Object.assign(check, { reviewed }));
}
