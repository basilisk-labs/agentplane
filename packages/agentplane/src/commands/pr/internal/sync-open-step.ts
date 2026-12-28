import type { PrPublicationCheck, PrPublicationPayload } from "./auto-commit.js";
import path from "node:path";
import { readFile } from "node:fs/promises";

import { taskExecutionBaseFromExtensions } from "@agentplaneorg/core/tasks";

import { exitCodeForError } from "../../../cli/exit-codes.js";
import { writeJsonStableIfChanged, writeTextIfChanged } from "../../../shared/write-if-changed.js";
import { CliError } from "../../../shared/errors.js";
import {
  buildObservedChangeRequestMeta,
  buildOpenedPrMeta,
  resolvePrBatchIncludedTaskIds,
  type PrMeta,
  withPrArtifactLifecycleState,
} from "../../shared/pr-meta.js";
import {
  buildGithubPrTitle,
  renderGithubPrBody,
  renderPrAutoSummary,
  renderPrReviewDocument,
  validateArtifactsLanguage,
} from "./review-template.js";
import { computePrDiffstat } from "./sync-branch.js";
import {
  formatChangeRequestLink,
  observeExistingChangeRequestByBranch,
  resolveChangeRequestIdentity,
  shouldPersistObservedChangeRequestIdentity,
  tryCreateChangeRequest,
} from "./change-request-provider.js";
import { toRecordedGitHostIdentity, type GitHostIdentity } from "./git-host-identity.js";
import { digestPrDiffstatText } from "./freshness.js";
import type { PrOpenOutcome, PrRemoteMode, PrSyncCommonState } from "./sync-model.js";
import { resolveProviderBaseBranch } from "./provider-base.js";

export async function runPrOpenSync(
  common: PrSyncCommonState,
  opts: {
    author?: string;
    remoteMode: PrRemoteMode;
    requirePublicationRemote?: boolean;
    beforeWrite?: PrPublicationCheck;
  },
): Promise<{
  meta: PrMeta;
  openOutcome?: PrOpenOutcome;
}> {
  const beforeWrite = opts.beforeWrite;
  const diffstat = common.baseBranch
    ? await computePrDiffstat({
        gitRoot: common.resolved.gitRoot,
        baseBranch: common.baseBranch,
        branch: common.branch,
        prDir: common.prDir,
        tasksPath: common.tasksPath,
      })
    : "";
  let identity: GitHostIdentity | null = null;
  let remoteFailure: string | undefined;
  let identityFailure: string | null = null;
  try {
    identity = await resolveChangeRequestIdentity({
      gitRoot: common.resolved.gitRoot,
      branch: common.branch,
      recorded: common.existingMeta?.provider ?? null,
    });
  } catch (error) {
    if (common.existingMeta?.provider) throw error;
    if (
      opts.requirePublicationRemote &&
      error instanceof CliError &&
      error.context?.reason_code === "git_host_remote_ambiguous"
    )
      remoteFailure = error.message;
    identityFailure = error instanceof Error ? error.message : String(error);
  }
  const providerBase =
    common.reviewedPublicationBase?.providerBase ??
    (identity && opts.remoteMode !== "sync-only"
      ? await resolveProviderBaseBranch({
          gitRoot: common.resolved.gitRoot,
          baseRef: common.baseBranch,
          baseSha: taskExecutionBaseFromExtensions(common.task.extensions)?.base_sha ?? null,
          identity,
        })
      : common.providerBaseBranch);
  let nextMeta: PrMeta = buildOpenedPrMeta({
    taskId: common.task.id,
    relatedTaskIds: common.relatedTaskIds,
    branch: common.branch,
    at: common.now,
    previousMeta: common.existingMeta,
    base: providerBase,
    diffstatDigest: digestPrDiffstatText(diffstat ? `${diffstat}\n` : ""),
  });
  if (identity) nextMeta.provider = toRecordedGitHostIdentity(identity);
  const linkedExistingOutcome =
    typeof nextMeta.pr_number === "number" && nextMeta.pr_number > 0
      ? {
          action: "linked-existing" as const,
          message: formatChangeRequestLink(
            {
              provider: nextMeta.provider?.kind ?? "github",
              prNumber: nextMeta.pr_number,
              prUrl: nextMeta.pr_url ?? null,
            },
            "linked to",
          ),
        }
      : null;
  let openOutcome: PrOpenOutcome | undefined;
  const previousDocument = await readFile(common.reviewPath, "utf8").catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  });
  const githubTitle = buildGithubPrTitle(common.task);
  const githubBody = renderGithubPrBody({
    task: common.task,
    relatedTaskIds: resolvePrBatchIncludedTaskIds(nextMeta),
    handoffNotes: common.handoffNotes,
    autoSummary: renderPrAutoSummary({
      previousDocument,
      updatedAt: nextMeta.updated_at,
      branch: common.branch,
      diffstat,
    }),
  });
  const preparedPayload = identity
    ? JSON.stringify({
        identity: { ...identity },
        branch: common.branch,
        baseBranch: providerBase,
        title: githubTitle,
        body: githubBody,
      })
    : null;
  const checkProviderWrite = async (payload: PrPublicationPayload) => {
    if (!preparedPayload || JSON.stringify(payload) !== preparedPayload)
      throw new Error("Publication provider payload changed");
    await beforeWrite!(true, payload);
  };
  const uncertainCreate = common.existingMeta?.artifact_state_reason?.includes(
    "create outcome uncertain",
  );
  const observedChangeRequest = identity
    ? await observeExistingChangeRequestByBranch({
        gitRoot: common.resolved.gitRoot,
        branch: common.branch,
        baseBranch: providerBase,
        ...(uncertainCreate ? { requireUnique: true } : {}),
        identity,
      }).then((result) => {
        if (result.state === "unavailable" && opts.remoteMode !== "sync-only")
          throw new Error("Provider observation is unavailable; publication is not safe to retry");
        return result.state === "found" ? result.pr : null;
      })
    : null;
  const uncertainProof = observedChangeRequest as {
    headSha?: unknown;
    headRef?: unknown;
    base?: unknown;
    title?: unknown;
    body?: unknown;
  } | null;
  if (
    uncertainCreate &&
    (uncertainProof?.headSha !== common.headSha ||
      uncertainProof?.headRef !== common.branch ||
      uncertainProof?.base !== providerBase ||
      uncertainProof?.title !== githubTitle ||
      uncertainProof?.body !== githubBody)
  )
    throw new Error("Provider create outcome uncertain; exact payload reconciliation is required");
  if (observedChangeRequest) {
    if (shouldPersistObservedChangeRequestIdentity(observedChangeRequest)) {
      nextMeta = buildObservedChangeRequestMeta({
        meta: nextMeta,
        observed: {
          ...observedChangeRequest,
          providerIdentity: toRecordedGitHostIdentity(observedChangeRequest.identity),
        },
        at: common.now,
      });
    }
    openOutcome = {
      action: "linked-existing",
      message: formatChangeRequestLink(observedChangeRequest, "linked to"),
      artifactState: "open",
    };
  } else if (remoteFailure) {
    // Persist the failed hosted preflight before returning the Git error.
    nextMeta = withPrArtifactLifecycleState(
      nextMeta,
      { kind: "remote_failed", reason: remoteFailure },
      common.now,
    );
  } else if (opts.remoteMode === "sync-only") {
    openOutcome = linkedExistingOutcome ?? {
      action: "sync-only",
      message: "local PR artifacts synced; remote PR creation skipped (--sync-only)",
      artifactState: "open",
    };
  } else {
    if (uncertainCreate)
      throw new Error("Provider create outcome uncertain; reconcile before another attempt");
    if (identity && !common.headSha) throw new Error("Prepared publication HEAD is unavailable");
    const createdChangeRequest = identity
      ? await tryCreateChangeRequest({
          gitRoot: common.resolved.gitRoot,
          branch: common.branch,
          baseBranch: providerBase,
          title: githubTitle,
          body: githubBody,
          identity,
          expectedHead: common.headSha,
          beforeWrite: beforeWrite ? checkProviderWrite : undefined,
        })
      : {
          observed: null,
          stagedReason: identityFailure ?? "Git host identity unavailable",
          artifactState: "remote_failed" as const,
        };
    if (createdChangeRequest.observed) {
      if (shouldPersistObservedChangeRequestIdentity(createdChangeRequest.observed)) {
        nextMeta = buildObservedChangeRequestMeta({
          meta: nextMeta,
          observed: {
            ...createdChangeRequest.observed,
            providerIdentity: toRecordedGitHostIdentity(createdChangeRequest.observed.identity),
          },
          at: common.now,
        });
      }
      openOutcome = {
        action: "created",
        message: formatChangeRequestLink(createdChangeRequest.observed, "created"),
        artifactState: "open",
      };
    } else {
      const artifactState = createdChangeRequest.artifactState ?? "remote_staged";
      nextMeta = withPrArtifactLifecycleState(
        nextMeta,
        {
          kind: artifactState,
          reason: createdChangeRequest.stagedReason ?? "remote change-request creation unavailable",
        },
        common.now,
      );
      openOutcome = linkedExistingOutcome ?? {
        action: "staged",
        message:
          artifactState === "remote_failed"
            ? `local PR artifacts synced; remote change-request creation failed (${createdChangeRequest.stagedReason ?? "remote creation unavailable"})`
            : `local PR artifacts synced; remote change-request creation staged (${createdChangeRequest.stagedReason ?? "remote creation unavailable"})`,
        artifactState,
      };
    }
  }
  const nextAutoSummary = renderPrAutoSummary({
    previousDocument,
    updatedAt: nextMeta.updated_at,
    branch: common.branch,
    diffstat,
  });
  const nextReview = renderPrReviewDocument({
    task: common.task,
    author: opts.author,
    createdAt: common.createdAt,
    branch: common.branch,
    relatedTaskIds: resolvePrBatchIncludedTaskIds(nextMeta),
    handoffNotes: common.handoffNotes,
    autoSummary: nextAutoSummary,
  });
  const nextGithubBody = renderGithubPrBody({
    task: common.task,
    relatedTaskIds: resolvePrBatchIncludedTaskIds(nextMeta),
    handoffNotes: common.handoffNotes,
    autoSummary: nextAutoSummary,
  });
  const errors: string[] = [];
  validateArtifactsLanguage({
    texts: {
      reviewText: nextReview,
      githubTitleText: githubTitle,
      githubBodyText: nextGithubBody,
    },
    relReviewPath: path.relative(common.resolved.gitRoot, common.reviewPath),
    relGithubTitlePath: path.relative(common.resolved.gitRoot, common.githubTitlePath),
    relGithubBodyPath: path.relative(common.resolved.gitRoot, common.githubBodyPath),
    artifactsLanguage: common.artifactsLanguage,
    errors,
  });
  if (errors.length > 0) {
    throw new CliError({
      exitCode: exitCodeForError("E_VALIDATION"),
      code: "E_VALIDATION",
      message: errors.join("\n"),
    });
  }
  await writeJsonStableIfChanged(common.metaPath, nextMeta);
  await writeTextIfChanged(common.diffstatPath, diffstat ? `${diffstat}\n` : "");
  await writeTextIfChanged(common.reviewPath, nextReview);
  await writeTextIfChanged(common.githubTitlePath, `${githubTitle}\n`);
  await writeTextIfChanged(common.githubBodyPath, nextGithubBody);
  if (remoteFailure) {
    throw new CliError({
      exitCode: exitCodeForError("E_GIT"),
      code: "E_GIT",
      message: `PR publication left uncommitted task artifacts: ${remoteFailure}`,
    });
  }
  return { meta: nextMeta, openOutcome };
}
