import type { PrPublicationCheck } from "./auto-commit.js";
import { resolveReviewedPublicationBase } from "./reviewed-publication-base.js";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { resolveBaseBranch } from "@agentplaneorg/core/git";
import type { AgentplaneConfig } from "@agentplaneorg/core/config";
import { taskExecutionBaseFromExtensions } from "@agentplaneorg/core/tasks";

import { mapBackendError } from "../../../cli/error-map.js";
import { exitCodeForError } from "../../../cli/exit-codes.js";
import { fileExists } from "../../../cli/fs-utils.js";
import { workflowModeMessage } from "../../../cli/output.js";
import { CliError } from "../../../shared/errors.js";
import { emitTraceEvent } from "../../../shared/trace-events.js";
import type { TaskData } from "../../../backends/task-backend.js";
import { INCIDENTS_POLICY_PATH } from "../../../runtime/incidents/index.js";
import { parsePrMeta, type PrMeta } from "../../shared/pr-meta.js";
import {
  loadBackendTask,
  loadCommandContext,
  type CommandContext,
} from "../../shared/task-backend.js";
import { resolvePrPaths } from "./pr-paths.js";
import { readPrHandoffNotes } from "./note-store.js";
import { validateBranchPrBatchIncludedTasks } from "./batch-validation.js";
import {
  currentBranchMatchesTask,
  resolvePrSyncBranch,
  resolveRenderableBranchHead,
} from "./sync-branch.js";
import {
  normalizeBranchPrBatchIncludedTaskIds,
  normalizeRelatedTaskIds,
  recordBranchPrBatchOwnership,
} from "./sync-batch-ownership.js";
import type {
  PrOpenOutcome,
  PrRemoteMode,
  PrSyncCommonState,
  PrSyncResolved,
} from "./sync-model.js";
import { resolvePrMetadataBaseBranch } from "./provider-base.js";
import { runPrOpenSync } from "./sync-open-step.js";
import { nowIso, readTextIfExists, restoreIncidentRegistryIfNeeded } from "./sync-support.js";
import { runPrUpdateSync } from "./sync-update-step.js";
import { assertBranchTaskArtifactOwnership } from "./branch-task-artifact-ownership.js";
import { assertTaskOwnedPrSync } from "../adoption-store.js";

type PrSyncMode = "open" | "update";
export type { PrOpenOutcome, PrRemoteMode } from "./sync-model.js";

async function buildPrSyncCommonState(opts: {
  task: TaskData;
  resolved: PrSyncResolved;
  prDir: string;
  metaPath: string;
  diffstatPath: string;
  notesPath: string;
  verifyLogPath: string;
  reviewPath: string;
  githubTitlePath: string;
  githubBodyPath: string;
  artifactsLanguage: AgentplaneConfig["artifacts_language"];
  existingMeta: PrMeta | null;
  relatedTaskIds?: string[];
  branch: string;
  baseBranch: string | null;
  reviewedPublicationBase?: { comparisonBase: string; providerBase: string } | null;
  workflowDir: string;
  tasksPath: string;
}): Promise<PrSyncCommonState> {
  const handoffNotes = await readPrHandoffNotes(opts.notesPath);
  const now = nowIso();
  const createdAt = opts.existingMeta?.created_at ?? now;
  const { headSha, artifactRefresh } = await resolveRenderableBranchHead({
    gitRoot: opts.resolved.gitRoot,
    taskId: opts.task.id,
    branch: opts.branch,
  });
  const providerBaseBranch =
    opts.reviewedPublicationBase?.providerBase ??
    (await resolvePrMetadataBaseBranch({
      gitRoot: opts.resolved.gitRoot,
      baseRef: opts.baseBranch,
      baseSha: taskExecutionBaseFromExtensions(opts.task.extensions)?.base_sha ?? null,
    }));
  return {
    task: opts.task,
    resolved: opts.resolved,
    workflowDir: opts.workflowDir,
    tasksPath: opts.tasksPath,
    prDir: opts.prDir,
    metaPath: opts.metaPath,
    diffstatPath: opts.diffstatPath,
    notesPath: opts.notesPath,
    verifyLogPath: opts.verifyLogPath,
    reviewPath: opts.reviewPath,
    githubTitlePath: opts.githubTitlePath,
    githubBodyPath: opts.githubBodyPath,
    artifactsLanguage: opts.artifactsLanguage,
    existingMeta: opts.existingMeta,
    relatedTaskIds: normalizeRelatedTaskIds(opts.relatedTaskIds, opts.task.id),
    handoffNotes,
    now,
    createdAt,
    branch: opts.branch,
    baseBranch: opts.baseBranch,
    headSha,
    artifactRefresh,
    providerBaseBranch,
    reviewedPublicationBase: opts.reviewedPublicationBase ?? null,
  };
}

export async function ensurePrArtifactsSynced(opts: {
  ctx?: CommandContext;
  cwd: string;
  rootOverride?: string;
  taskId: string;
  author?: string;
  branch?: string;
  base?: string;
  workflowMode?: "direct" | "branch_pr";
}): Promise<{
  branch: string;
  prDir: string;
  resolved: { gitRoot: string };
} | null> {
  const ctx =
    opts.ctx ??
    (await loadCommandContext({ cwd: opts.cwd, rootOverride: opts.rootOverride ?? null }));
  const { resolved, config, prDir, metaPath } = await resolvePrPaths({ ...opts, ctx });
  const workflowMode = opts.workflowMode ?? config.workflow_mode;
  if (workflowMode !== "branch_pr") return null;

  const resolvedBranch = await resolvePrSyncBranch({
    gitRoot: resolved.gitRoot,
    metaPath,
    taskId: opts.taskId,
    branch: opts.branch,
  });
  const branch = resolvedBranch.branch?.trim() ?? "";
  if (!branch) return null;
  if (
    resolvedBranch.source === "current" &&
    !currentBranchMatchesTask(config.branch.task_prefix, branch, opts.taskId)
  ) {
    return null;
  }

  const primaryTask = await ctx.taskBackend.getTask(opts.taskId);
  const taskBase = taskExecutionBaseFromExtensions(primaryTask?.extensions)?.base_ref;
  const baseBranch = await resolveBaseBranch({
    cwd: opts.cwd,
    rootOverride: opts.rootOverride ?? null,
    cliBaseOpt: opts.base ?? taskBase ?? null,
    mode: workflowMode,
  });
  if (resolvedBranch.source === "current" && baseBranch && branch === baseBranch) {
    return null;
  }

  const existingMeta = (await fileExists(metaPath))
    ? parsePrMeta(await readFile(metaPath, "utf8"), opts.taskId)
    : null;
  assertTaskOwnedPrSync(existingMeta);
  const preservedIncludedTaskIds = normalizeRelatedTaskIds(
    [
      ...(existingMeta?.batch?.included_task_ids ?? []),
      ...(primaryTask ? normalizeBranchPrBatchIncludedTaskIds(primaryTask, opts.taskId) : []),
    ],
    opts.taskId,
  );

  const reviewPath = path.join(prDir, "review.md");
  const artifactsExist = (await fileExists(metaPath)) && (await fileExists(reviewPath));
  if (!artifactsExist) {
    await syncPrArtifacts({
      ...opts,
      ctx,
      mode: "open",
      author: opts.author,
      branch,
      includeTaskIds: preservedIncludedTaskIds,
      remoteMode: "sync-only",
      base: baseBranch ?? undefined,
    });
  }
  const result = await syncPrArtifacts({
    ...opts,
    ctx,
    mode: "update",
    branch,
    includeTaskIds: preservedIncludedTaskIds,
    base: baseBranch ?? undefined,
  });
  return { ...result, branch };
}

export async function syncPrArtifacts(opts: {
  ctx?: CommandContext;
  cwd: string;
  rootOverride?: string;
  taskId: string;
  mode: PrSyncMode;
  author?: string;
  branch?: string;
  includeTaskIds?: string[];
  remoteMode?: PrRemoteMode;
  requirePublicationRemote?: boolean;
  beforeWrite?: PrPublicationCheck;
  workflowMode?: "direct" | "branch_pr";
  base?: string;
}): Promise<{
  meta: PrMeta;
  prDir: string;
  resolved: { gitRoot: string };
  openOutcome?: PrOpenOutcome;
}> {
  try {
    const ctx =
      opts.ctx ??
      (await loadCommandContext({ cwd: opts.cwd, rootOverride: opts.rootOverride ?? null }));
    const workflowMode = opts.workflowMode ?? ctx.config.workflow_mode;
    emitTraceEvent({
      component: "pr-sync",
      event: "sync_started",
      details: { task_id: opts.taskId, mode: opts.mode, backend: ctx.backendId },
    });
    const { task } = await loadBackendTask({
      ctx,
      cwd: opts.cwd,
      rootOverride: opts.rootOverride,
      taskId: opts.taskId,
      preferBranchSnapshot: workflowMode === "branch_pr",
    });
    const {
      resolved,
      config,
      prDir,
      metaPath,
      diffstatPath,
      notesPath,
      verifyLogPath,
      reviewPath,
      githubTitlePath,
      githubBodyPath,
    } = await resolvePrPaths({ ...opts, ctx });
    const incidentsTextBefore = await readTextIfExists(
      path.join(resolved.gitRoot, INCIDENTS_POLICY_PATH),
    );

    try {
      if (workflowMode !== "branch_pr") {
        throw new CliError({
          exitCode: exitCodeForError("E_USAGE"),
          code: "E_USAGE",
          message: workflowModeMessage(workflowMode, "branch_pr"),
        });
      }

      const resolvedBranch = await resolvePrSyncBranch({
        gitRoot: resolved.gitRoot,
        metaPath,
        taskId: task.id,
        branch: opts.branch,
      });
      const branch = resolvedBranch.branch?.trim() ?? "";
      if (!branch) {
        throw new CliError({
          exitCode: exitCodeForError("E_USAGE"),
          code: "E_USAGE",
          message: "Branch could not be resolved (use --branch).",
        });
      }

      const metaExists = await fileExists(metaPath);
      const reviewExists = await fileExists(reviewPath);
      if (opts.mode === "update" && (!metaExists || !reviewExists)) {
        const missing: string[] = [];
        if (!metaExists) missing.push(path.relative(resolved.gitRoot, metaPath));
        if (!reviewExists) missing.push(path.relative(resolved.gitRoot, reviewPath));
        throw new CliError({
          exitCode: exitCodeForError("E_VALIDATION"),
          code: "E_VALIDATION",
          message: `PR artifacts missing: ${missing.join(", ")} (run \`agentplane pr open\`)`,
        });
      }

      const existingMeta =
        metaExists && (await fileExists(metaPath))
          ? parsePrMeta(await readFile(metaPath, "utf8"), task.id)
          : null;
      assertTaskOwnedPrSync(existingMeta);
      const executionBase = taskExecutionBaseFromExtensions(task.extensions);
      const taskBase = executionBase?.base_ref;
      const frozenBase = await resolveBaseBranch({
        cwd: opts.cwd,
        rootOverride: opts.rootOverride ?? null,
        cliBaseOpt: opts.base ?? taskBase ?? null,
        mode: workflowMode,
      });
      const reviewedPublicationBase = await resolveReviewedPublicationBase({
        command: ctx,
        task,
        branch,
        fallback: frozenBase,
      });
      const baseBranch = reviewedPublicationBase?.comparisonBase ?? frozenBase;
      const validatedIncludedTaskIds = await validateBranchPrBatchIncludedTasks({
        ctx,
        primaryTaskId: task.id,
        includeTaskIds: opts.includeTaskIds,
        primaryBranch: branch,
      });
      if (baseBranch) {
        await assertBranchTaskArtifactOwnership({
          gitRoot: resolved.gitRoot,
          baseBranch,
          branch,
          workflowDir: config.paths.workflow_dir,
          tasksPath: config.paths.tasks_path,
          primaryTaskId: task.id,
          ...(executionBase?.base_sha
            ? {
                providerUpdate: {
                  command: ctx,
                  frozenBase: executionBase.base_sha,
                },
              }
            : {}),
          includedTaskIds: validatedIncludedTaskIds,
          authorizedForeignArtifactCleanupRoots:
            task.execution_contract?.authority.writable_roots ?? [],
        });
      }
      const previousIncludedTaskIds = normalizeRelatedTaskIds(
        [
          ...(existingMeta?.batch?.included_task_ids ?? []),
          ...normalizeBranchPrBatchIncludedTaskIds(task, task.id),
        ],
        task.id,
      );
      const taskWithBatchOwnership = await recordBranchPrBatchOwnership({
        ctx,
        primaryTask: task,
        previousIncludedTaskIds,
        includedTaskIds: validatedIncludedTaskIds,
        branch,
        base: baseBranch,
        updatedAt: nowIso(),
      });

      await mkdir(prDir, { recursive: true });

      const common = await buildPrSyncCommonState({
        task: taskWithBatchOwnership,
        resolved,
        workflowDir: config.paths.workflow_dir,
        tasksPath: config.paths.tasks_path,
        prDir,
        metaPath,
        diffstatPath,
        notesPath,
        verifyLogPath,
        reviewPath,
        githubTitlePath,
        githubBodyPath,
        artifactsLanguage: config.artifacts_language,
        existingMeta,
        relatedTaskIds: validatedIncludedTaskIds,
        branch,
        baseBranch,
        reviewedPublicationBase,
      });

      if (opts.mode === "open") {
        const remoteMode = opts.remoteMode ?? "auto";
        const { meta, openOutcome } = await runPrOpenSync(common, {
          author: opts.author,
          remoteMode,
          requirePublicationRemote: opts.requirePublicationRemote,
          beforeWrite: opts.beforeWrite,
        });
        emitTraceEvent({
          component: "pr-sync",
          event: "sync_completed",
          details: {
            task_id: task.id,
            mode: opts.mode,
            branch,
            action: openOutcome?.action ?? null,
          },
        });
        return { meta, prDir, resolved, openOutcome };
      }
      const { meta } = await runPrUpdateSync(common);
      emitTraceEvent({
        component: "pr-sync",
        event: "sync_completed",
        details: { task_id: task.id, mode: opts.mode, branch, action: "updated" },
      });
      return { meta, prDir, resolved };
    } finally {
      // Artifact writes bypass GitContext, so publication needs a fresh status observation.
      ctx.git.invalidateStatus();
      await restoreIncidentRegistryIfNeeded({
        gitRoot: resolved.gitRoot,
        previousText: incidentsTextBefore,
      });
    }
  } catch (err) {
    emitTraceEvent({
      component: "pr-sync",
      event: "sync_failed",
      details: {
        task_id: opts.taskId,
        mode: opts.mode,
        error: err instanceof Error ? err.name : "UnknownError",
      },
    });
    if (err instanceof CliError) throw err;
    throw mapBackendError(err, { command: "pr sync", root: opts.rootOverride ?? null });
  }
}
