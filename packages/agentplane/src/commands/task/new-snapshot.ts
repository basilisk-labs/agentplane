import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import {
  gitCurrentBranch,
  listWorktrees,
  parseTaskIdFromBranch,
  gitEnv,
  gitRevParse,
  gitShowFile,
  toGitPath,
} from "@agentplaneorg/core/git";
import { execFileAsync } from "@agentplaneorg/core/process";
import type { taskKernel as k } from "@agentplaneorg/core/tasks";
import type { LocalBackend, TaskData } from "../../backends/task-backend.js";
import { listLocalTasks } from "../../backends/task-backend/local-backend-read.js";
import {
  decodeCompletedScopeTask,
  completedScopeAdmissionIds,
  completedScopeProofDirectory,
} from "../../adapters/task-backend/completed-scope-admission.js";
import { readKernelRecord } from "../../adapters/task-backend/kernel-record.js";
import { CliError } from "../../shared/errors.js";
import { resolveCommonGitDirectory } from "../../shared/env.js";
import type { CommandContext } from "../shared/task-backend.js";
import {
  authenticateSource,
  resolveAuthoritativeTaskWorktree,
  resolveTaskBranchFromContext,
  needsCompletedScopeAuthentication,
} from "../shared/task-backend-branch-snapshot.js";
import { resolveLogicalRepositoryIdentity } from "./execution-authority-context.js";

import {
  readContainedStableTextWithIdentityNoFollow,
  type ContainedPathChainIdentity,
  assertContainedPathChainIdentityUnchanged,
} from "../../shared/contained-stable-file.js";
import { validateTaskId } from "../../backends/task-backend/shared/id.js";

function refuse(reason: string): never {
  throw new CliError({
    code: "E_VALIDATION",
    exitCode: 3,
    message: "Incomplete task creation snapshot: " + reason,
  });
}
function digest(raw: string | Buffer) {
  return createHash("sha256").update(raw).digest("hex");
}

function pinSource(bytes: Buffer, identity: ContainedPathChainIdentity) {
  return {
    digest: digest(bytes),
    chain: identity.identities.map(({ path, dev, ino }) => [path, String(dev), String(ino)]),
  };
}

// Only an absent task proof tree is portable. Partial trees require strict authentication.
async function absent(common: string, task: TaskData) {
  const ids = completedScopeAdmissionIds(task);
  if (ids.length === 0) return false;
  const dir = path.dirname(completedScopeProofDirectory(common, task.id, ids[0]!));
  let current = common;
  for (const component of path.relative(common, dir).split(path.sep)) {
    current = path.join(current, component);
    try {
      const entry = await lstat(current);
      if (!entry.isDirectory()) refuse("invalid proof directory");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      throw error;
    }
  }
  return false;
}

export function checkCreationDependencies(
  tasks: Pick<TaskData, "id" | "depends_on">[],
  unverified: ReadonlySet<string>,
  id: string,
  deps: string[],
) {
  const graph = new Map(tasks.map((t) => [t.id, t.depends_on ?? []]));
  if (graph.has(id) || graph.size !== tasks.length) refuse("conflicting task identity");
  // Forward references are allowed in fully verified stores.
  if (unverified.size === 0) return;
  for (const edges of graph.values())
    for (const edge of edges) if (!graph.has(edge)) refuse("missing historical dependency " + edge);
  const seen = new Set<string>();
  const pending = [...deps];
  while (pending.length > 0) {
    const next = pending.pop()!;
    if (seen.has(next) || next === id) continue;
    if (unverified.has(next)) refuse("unverified dependency " + next);
    seen.add(next);
    const edges = graph.get(next);
    if (!edges) refuse("missing dependency " + next);
    pending.push(...edges);
  }
}

// A command memo can outlive a registration. Each pass must resolve live owners afresh.
async function includeRegisteredOwners(
  ctx: CommandContext,
  relative: string,
  tasks: TaskData[],
  sources: Map<string, ReturnType<typeof pinSource>>,
) {
  const root = ctx.resolvedProject.gitRoot;
  const inventory = await listWorktrees(root);
  const fresh: CommandContext = {
    ...ctx,
    memo: { taskWorktreeInventory: Promise.resolve(inventory) },
  };
  const owners = [];
  const common = await resolveCommonGitDirectory(root);
  for (const entry of inventory) {
    const taskId =
      entry.branch && parseTaskIdFromBranch(ctx.config.branch.task_prefix, entry.branch);
    if (!taskId) continue;
    validateTaskId(taskId);
    const branch = await resolveTaskBranchFromContext({ ctx: fresh, taskId });
    if (!branch) refuse("unresolved task branch " + taskId);
    const owner = await resolveAuthoritativeTaskWorktree({
      ctx: fresh,
      taskId,
      branch,
      requireRegistration: true,
    });
    if (owner?.path !== entry.path || (await realpath(entry.path)) !== entry.path)
      refuse("invalid registered owner " + taskId);
    const metadata = await lstat(path.join(owner.path, ".git"));
    if (
      metadata.isSymbolicLink() ||
      (await resolveCommonGitDirectory(owner.path)) !== common ||
      (await gitRevParse(owner.path, ["--show-toplevel"])) !== owner.path ||
      (await gitCurrentBranch(owner.path)) !== owner.branch
    )
      refuse("invalid registered owner " + taskId);
    const head = await gitRevParse(owner.path, ["HEAD^{commit}"]);
    const file = path.join(owner.path, relative, taskId, "README.md");
    const source = {
      repository_root: owner.path,
      file_path: file,
      label: "registered task intake source",
    };
    const {
      contents: raw,
      bytes,
      identity,
    } = await readContainedStableTextWithIdentityNoFollow({
      ...source,
      max_bytes: 64 * 1024 * 1024,
    });
    const task = decodeCompletedScopeTask(raw, file, taskId);
    const pin = pinSource(bytes, identity);
    const primary = sources.get(taskId);
    if (primary !== undefined && primary.digest !== pin.digest)
      refuse("conflicting registered source " + taskId);
    const repository = await resolveLogicalRepositoryIdentity({
      git_root: owner.path,
      task,
      create_if_missing: false,
    });
    if (needsCompletedScopeAuthentication(task))
      await authenticateSource(fresh, task, raw, file, owner.path);
    if (readKernelRecord(task, repository as k.Sha256Digest).kind === "malformed")
      refuse("invalid registered task " + taskId);
    await assertContainedPathChainIdentityUnchanged(identity, source.label);
    if (primary === undefined) {
      tasks.push(task);
      sources.set(taskId, pin);
    }
    owners.push([taskId, owner, common, head, repository, file, pin]);
  }
  return { inventory, owners };
}

// This view is private to the two structural checks under the task creation lock.
export async function readCreationSnapshot(ctx: CommandContext) {
  const backend = ctx.taskBackend;
  if (!ctx.memo.completedScopeDiagnosticProjection || !("root" in backend)) return null;
  const localBackend = backend as LocalBackend;
  if (localBackend.historyRoot) return null;
  const root = ctx.resolvedProject.gitRoot;
  const relative = toGitPath(path.relative(root, localBackend.root));
  async function scan(local: LocalBackend) {
    const head = await gitRevParse(root, ["HEAD"]).catch(() => null);
    const sources = new Map<string, ReturnType<typeof pinSource>>();
    const unverified = new Set<string>();
    const tasks = (await listLocalTasks(
      {
        root: local.root,
        updatedBy: local.updatedBy,
        setLastListWarnings(w) {
          if (w.length > 0) refuse(w[0]!);
        },
      },
      "full",
      {
        strictRoot: true,
        writeIndex: false,
        writeProjection: false,
        observeSource(id, bytes, identity) {
          sources.set(id, pinSource(bytes, identity));
        },
      },
    )) as TaskData[];
    if (head) {
      const { stdout } = await execFileAsync(
        "git",
        ["ls-tree", "-rz", "--name-only", head, "--", relative],
        { cwd: root, env: gitEnv(), maxBuffer: 32 * 1024 * 1024 },
      );
      for (const name of String(stdout).split("\0")) {
        const parts = name.slice(relative.length + 1).split("/");
        if (parts.length === 2 && parts[1] === "README.md" && !sources.has(parts[0]!))
          refuse("missing tracked task " + parts[0]);
      }
    }
    for (const task of tasks) {
      if (!needsCompletedScopeAuthentication(task)) continue;
      const common = await resolveCommonGitDirectory(root);
      if (!(await absent(common, task))) {
        const verified = await local.getTask(task.id);
        if (!verified || JSON.stringify(verified) !== JSON.stringify(task))
          refuse("changed authenticated source");
        continue;
      }
      const identity = await resolveLogicalRepositoryIdentity({
        git_root: root,
        task,
        create_if_missing: false,
      });
      const read = readKernelRecord(task, identity as k.Sha256Digest);
      const kernel = task.extensions?.task_kernel as { aggregate?: { state?: string } } | undefined;
      if (
        !head ||
        task.status !== "DONE" ||
        kernel?.aggregate?.state !== "COMPLETED" ||
        read.kind !== "malformed" ||
        read.reason !== "completed_scope_admission_unproven" ||
        digest(await gitShowFile(root, head, relative + "/" + task.id + "/README.md")) !==
          sources.get(task.id)?.digest
      )
        refuse("invalid completed scope source " + task.id);
      unverified.add(task.id);
    }
    const owners = await includeRegisteredOwners(ctx, relative, tasks, sources);
    return {
      tasks: tasks.map(({ id, title, status, depends_on }) => ({ id, title, status, depends_on })),
      unverified,
      pin: JSON.stringify([
        head,
        owners,
        tasks.map((t) => [t.id, sources.get(t.id), unverified.has(t.id)]),
      ]),
    };
  }
  const snapshot = await scan(localBackend);
  return {
    tasks: snapshot.tasks,
    unverified: snapshot.unverified,
    checkDependencies: (id: string, deps: string[]) =>
      checkCreationDependencies(snapshot.tasks, snapshot.unverified, id, deps),
    async revalidate() {
      const next = await scan(localBackend);
      if (next.pin !== snapshot.pin) refuse("source changed");
    },
  };
}
