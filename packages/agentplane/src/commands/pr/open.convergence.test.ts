import type * as AutoCommit from "./internal/auto-commit.js";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { cleanGitEnv } from "@agentplane/testkit/cli-core-pr-flow";
import * as glab from "./internal/glab-api.js";
import * as provider from "./internal/change-request-provider.js";
import { runPrOpenSync } from "./internal/sync-open-step.js";
import type { PrSyncCommonState } from "./internal/sync-model.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { CommandContext } from "../shared/task-backend.js";
import { buildObservedChangeRequestMeta, buildOpenedPrMeta } from "../shared/pr-meta.js";

const mocks = vi.hoisted(() => ({
  loadTaskCommandContext: vi.fn(),
  syncPrArtifacts: vi.fn(),
  maybeAutoCommitTaskPrArtifacts: vi.fn(),
  preparePrPublication: vi.fn(),
  pushTaskBranchUpstreamIfConfigured: vi.fn(),
  resolvePrFlowStatus: vi.fn(),
}));

vi.mock("../../runtime/task-execution-context/index.js", () => ({
  loadTaskCommandContext: mocks.loadTaskCommandContext,
}));
vi.mock("./internal/sync.js", () => ({ syncPrArtifacts: mocks.syncPrArtifacts }));
vi.mock("./internal/auto-commit.js", async (original) => ({
  ...(await original<typeof AutoCommit>()),
  preparePrPublication: mocks.preparePrPublication,
  maybeAutoCommitTaskPrArtifacts: mocks.maybeAutoCommitTaskPrArtifacts,
}));
vi.mock("./branch-publication.js", () => ({
  pushTaskBranchUpstreamIfConfigured: mocks.pushTaskBranchUpstreamIfConfigured,
}));
vi.mock("./flow-status.js", () => ({ resolvePrFlowStatus: mocks.resolvePrFlowStatus }));

import { cmdPrOpen } from "./open.js";

const taskId = "202610271638-AX942H";
const branch = `task/${taskId}/publication`;
const prDir = `/repo/.agentplane/tasks/${taskId}/pr`;

function syncedMeta(prNumber?: number) {
  return {
    branch,
    base: "main",
    ...(prNumber ? { pr_number: prNumber } : {}),
  };
}

function syncResult(prNumber?: number) {
  return {
    meta: syncedMeta(prNumber),
    prDir,
    resolved: { gitRoot: "/repo" },
    openOutcome: prNumber ? { action: "created", message: `created #${prNumber}` } : null,
  };
}

describe("native PR publication artifact convergence", () => {
  const statusChangedPaths = vi.fn();
  const getTask = vi.fn();
  const ctx = {
    resolvedProject: { gitRoot: "/repo" },
    config: {
      paths: { workflow_dir: ".agentplane/tasks", tasks_path: ".agentplane/tasks.json" },
    },
    git: { statusChangedPaths },
    taskBackend: { getTask },
  } as unknown as CommandContext;

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.preparePrPublication.mockResolvedValue(vi.fn().mockResolvedValue(undefined));
    statusChangedPaths.mockResolvedValue([]);
    getTask.mockResolvedValue({ id: taskId, revision: 1 });
    mocks.loadTaskCommandContext.mockResolvedValue({
      command: ctx,
      execution: { selected_mode: "branch_pr", base_ref: "main" },
    });
    mocks.syncPrArtifacts
      .mockResolvedValueOnce(syncResult())
      .mockResolvedValueOnce(syncResult(6947));
    mocks.maybeAutoCommitTaskPrArtifacts.mockResolvedValue("b".repeat(40));
    mocks.pushTaskBranchUpstreamIfConfigured.mockResolvedValue(true);
    mocks.resolvePrFlowStatus.mockResolvedValue({
      pr: { state: "OPEN", prNumber: 6947 },
      publication: { state: "aligned" },
    });
  });

  it("commits the observed PR link after creation and publishes the final head", async () => {
    const first = {
      head: "a".repeat(40),
      ref: `refs/heads/${branch}`,
      fetch: "origin-url",
      push: "origin-url",
    };
    const final = { ...first, head: "b".repeat(40) };
    mocks.maybeAutoCommitTaskPrArtifacts.mockResolvedValueOnce(first.head);
    for (const reviewed of [first, final]) {
      mocks.preparePrPublication.mockResolvedValueOnce(
        Object.assign(vi.fn().mockResolvedValue(undefined), { reviewed }),
      );
    }
    await expect(
      cmdPrOpen({ ctx, cwd: "/repo", taskId, author: "CODER", quiet: true }),
    ).resolves.toBe(0);

    expect(mocks.maybeAutoCommitTaskPrArtifacts).toHaveBeenCalledTimes(2);
    expect(mocks.preparePrPublication).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ expectedHead: first.head }),
    );
    expect(mocks.pushTaskBranchUpstreamIfConfigured).toHaveBeenCalledTimes(2);
    expect(mocks.preparePrPublication).toHaveBeenLastCalledWith(
      expect.objectContaining({ previous: first, expectedHead: final.head }),
    );
    expect(mocks.pushTaskBranchUpstreamIfConfigured).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ reviewed: first }),
    );
    expect(mocks.pushTaskBranchUpstreamIfConfigured).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ reviewed: final }),
    );
    expect(mocks.pushTaskBranchUpstreamIfConfigured).toHaveBeenLastCalledWith(
      expect.objectContaining({ branch, prNumber: 6947 }),
    );
    expect(mocks.resolvePrFlowStatus).toHaveBeenCalledTimes(1);
    expect(mocks.syncPrArtifacts).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ remoteMode: "sync-only" }),
    );
    expect(mocks.preparePrPublication).toHaveBeenCalled();
    const hostedCall = mocks.syncPrArtifacts.mock.calls[1]?.[0] as
      { beforeWrite?: unknown } | undefined;
    expect(typeof hostedCall?.beforeWrite).toBe("function");
    expect(mocks.syncPrArtifacts).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ remoteMode: "auto" }),
    );
  });

  it("does not create a second commit or push when the linked PR artifacts are unchanged", async () => {
    mocks.syncPrArtifacts.mockReset();
    mocks.syncPrArtifacts
      .mockResolvedValueOnce(syncResult(6947))
      .mockResolvedValueOnce(syncResult(6947));
    mocks.maybeAutoCommitTaskPrArtifacts.mockResolvedValue(false);

    await expect(
      cmdPrOpen({ ctx, cwd: "/repo", taskId, author: "CODER", quiet: true }),
    ).resolves.toBe(0);

    expect(mocks.maybeAutoCommitTaskPrArtifacts).toHaveBeenCalledTimes(2);
    expect(mocks.pushTaskBranchUpstreamIfConfigured).toHaveBeenCalledTimes(1);
    expect(mocks.resolvePrFlowStatus).toHaveBeenCalledTimes(1);
  });

  it("rejects a claim changed during payload verification", async () => {
    mocks.preparePrPublication.mockResolvedValue(
      vi.fn().mockImplementation(() => {
        getTask.mockResolvedValue({ id: taskId, revision: 2 });
        return Promise.resolve();
      }),
    );
    await expect(
      cmdPrOpen({ ctx, cwd: "/repo", taskId, author: "CODER", quiet: true }),
    ).rejects.toThrow("Publication task authority changed");
    expect(mocks.pushTaskBranchUpstreamIfConfigured).not.toHaveBeenCalled();
  });

  it("rejects a concurrent canonical task claim before publication", async () => {
    getTask
      .mockResolvedValueOnce({ id: taskId, revision: 1 })
      .mockResolvedValue({ id: taskId, revision: 2 });
    await expect(
      cmdPrOpen({ ctx, cwd: "/repo", taskId, author: "CODER", quiet: true }),
    ).rejects.toThrow("Publication task authority changed");
    expect(mocks.pushTaskBranchUpstreamIfConfigured).not.toHaveBeenCalled();
    expect(mocks.syncPrArtifacts).toHaveBeenCalledTimes(1);
  });

  it("preserves metadata and updated_at when the same hosted PR is observed again", () => {
    const observed = {
      prNumber: 6947,
      prUrl: "https://github.com/basilisk-labs/agentplane/pull/6947",
      status: "OPEN" as const,
      mergedAt: null,
      mergeCommit: null,
      base: "main",
      baseSha: "base-head",
      headSha: "branch-head",
      headRef: branch,
    };
    const first = buildObservedChangeRequestMeta({
      meta: buildOpenedPrMeta({
        taskId,
        branch,
        base: "main",
        previousMeta: null,
        at: "2026-10-27T16:00:00Z",
      }),
      observed,
      at: "2026-10-27T16:01:00Z",
    });
    const second = buildObservedChangeRequestMeta({
      meta: buildOpenedPrMeta({
        taskId,
        branch,
        base: "main",
        previousMeta: first,
        at: "2026-10-27T16:02:00Z",
      }),
      observed,
      at: "2026-10-27T16:02:00Z",
    });

    expect(second).toEqual(first);
    expect(second.updated_at).toBe("2026-10-27T16:01:00Z");
  });

  it("fails before a second push when the final PR artifact cannot be committed", async () => {
    statusChangedPaths.mockResolvedValue([`.agentplane/tasks/${taskId}/pr/meta.json`]);
    mocks.maybeAutoCommitTaskPrArtifacts.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    await expect(
      cmdPrOpen({ ctx, cwd: "/repo", taskId, author: "CODER", quiet: true }),
    ).rejects.toThrow("uncommitted task artifacts");
    expect(mocks.pushTaskBranchUpstreamIfConfigured).toHaveBeenCalledTimes(1);
    expect(mocks.resolvePrFlowStatus).not.toHaveBeenCalled();
  });

  it("does not claim success when the final artifact head cannot be published", async () => {
    mocks.pushTaskBranchUpstreamIfConfigured
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(new Error("push rejected"));

    await expect(
      cmdPrOpen({ ctx, cwd: "/repo", taskId, author: "CODER", quiet: true }),
    ).rejects.toThrow("push rejected");
    expect(mocks.resolvePrFlowStatus).not.toHaveBeenCalled();
  });

  it("does not claim success when the hosted PR head differs from the published head", async () => {
    mocks.resolvePrFlowStatus.mockResolvedValue({
      pr: { state: "OPEN", prNumber: 6947 },
      publication: { state: "hosted_mismatch" },
    });

    await expect(
      cmdPrOpen({ ctx, cwd: "/repo", taskId, author: "CODER", quiet: true }),
    ).rejects.toThrow("does not confirm the final local and upstream head");
  });

  it("keeps failed hosted creation staged without inventing a PR identity", async () => {
    mocks.syncPrArtifacts.mockReset();
    mocks.syncPrArtifacts.mockResolvedValueOnce(syncResult()).mockResolvedValueOnce({
      ...syncResult(),
      openOutcome: { action: "staged", message: "hosted creation unavailable" },
    });

    await expect(
      cmdPrOpen({ ctx, cwd: "/repo", taskId, author: "CODER", quiet: true }),
    ).resolves.toBe(0);

    expect(mocks.pushTaskBranchUpstreamIfConfigured).toHaveBeenLastCalledWith(
      expect.objectContaining({ prNumber: null }),
    );
    expect(mocks.resolvePrFlowStatus).not.toHaveBeenCalled();
  });

  it("keeps sync-only mode local and does not publish or read hosted state", async () => {
    await expect(
      cmdPrOpen({ ctx, cwd: "/repo", taskId, author: "CODER", syncOnly: true, quiet: true }),
    ).resolves.toBe(0);

    expect(mocks.syncPrArtifacts).toHaveBeenCalledTimes(1);
    expect(mocks.pushTaskBranchUpstreamIfConfigured).not.toHaveBeenCalled();
    expect(mocks.resolvePrFlowStatus).not.toHaveBeenCalled();
  });

  const phases = [
    "observation",
    "uncertain",
    "uncertain-absent",
    "ambiguous",
    "unique",
    "ordinary",
    "gitlab-ambiguous",
  ] as const;
  it.each(phases)(
    "checks publication safety during %s before provider creation or binding",
    async (phase) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "publication-provider-drift-"));
      const git = async (...args: string[]) => {
        const result = await promisify(execFile)("git", args, { cwd: root, env: cleanGitEnv() });
        return result.stdout.trim();
      };
      try {
        await git("init", "-b", "main");
        await git("config", "user.name", "Test");
        await git("config", "user.email", "test@example.invalid");
        await git("commit", "--allow-empty", "-m", "seed");
        await git("switch", "-c", branch);
        const head = await git("rev-parse", "HEAD");
        const remote = path.join(root, "remote.git");
        await git("init", "--bare", remote);
        await git("remote", "add", "origin", remote);
        await git("push", "origin", branch);
        const dir = path.join(root, "pr");
        await mkdir(dir);
        await writeFile(path.join(dir, "review.md"), "Review\n");
        const gitlab = phase === "gitlab-ambiguous";
        const identity = {
          provider: gitlab ? ("gitlab" as const) : ("github" as const),
          hostname: "example.invalid",
          remote: "origin",
          sourceProject: "owner/repo",
          targetProject: "owner/repo",
          sourceUrl: remote,
          targetUrl: remote,
        };
        vi.spyOn(provider, "resolveChangeRequestIdentity").mockResolvedValue(identity);
        const observe = vi
          .spyOn(provider, "observeExistingChangeRequestByBranch")
          .mockImplementation(async () => {
            if (phase === "observation")
              await git("commit", "--allow-empty", "-m", "unreviewed concurrent payload");
            return phase === "uncertain"
              ? ({
                  state: "found",
                  pr: {
                    headSha: head,
                    headRef: branch,
                    base: "main",
                    title: "Different",
                    body: "Different",
                  },
                } as never)
              : ({ state: "absent" } as never);
          });
        let writes = 0;
        const create = vi
          .spyOn(provider, "tryCreateChangeRequest")
          .mockImplementation(async (request) => {
            await request.beforeWrite?.({
              identity: request.identity,
              branch: request.branch,
              baseBranch: request.baseBranch,
              title: request.title,
              body: request.body,
            });
            writes++;
            return {
              observed: null,
              stagedReason: "fake provider",
              artifactState: "remote_failed",
            };
          });
        const common = {
          task: {
            id: taskId,
            title: "Exact payload",
            status: "DOING",
            description: "Fixture",
            priority: "medium",
            owner: "CODER",
            depends_on: [],
            verify: [],
            tags: [],
            extensions: {},
          },
          resolved: { gitRoot: root },
          workflowDir: ".agentplane/tasks",
          tasksPath: ".agentplane/tasks.json",
          prDir: dir,
          metaPath: path.join(dir, "meta.json"),
          diffstatPath: path.join(dir, "diffstat.txt"),
          notesPath: path.join(dir, "notes.md"),
          verifyLogPath: path.join(dir, "verify.log"),
          reviewPath: path.join(dir, "review.md"),
          githubTitlePath: path.join(dir, "github-title.txt"),
          githubBodyPath: path.join(dir, "github-body.md"),
          artifactsLanguage: "en",
          existingMeta: null,
          relatedTaskIds: [],
          handoffNotes: [],
          now: "2026-12-11T05:30:00Z",
          createdAt: "2026-12-11T05:30:00Z",
          branch,
          baseBranch: "main",
          headSha: head,
          artifactRefresh: false,
          providerBaseBranch: "main",
          reviewedPublicationBase: { comparisonBase: "main", providerBase: "main" },
        } as PrSyncCommonState;
        observe.mockResolvedValueOnce({ state: "absent" } as never);
        const materialized = await runPrOpenSync(common, { remoteMode: "sync-only" });
        if (gitlab || phase === "ambiguous" || phase === "unique" || phase === "ordinary") {
          observe.mockRestore();
          const lookup = vi.spyOn(provider, "observeExistingChangeRequestByBranch");
          const reason = gitlab
            ? "Existing GitLab MR differs from prepared HEAD"
            : "GitHub create outcome uncertain; reconcile before another attempt";
          if (phase !== "ordinary") {
            await writeFile(
              common.metaPath,
              JSON.stringify({
                ...materialized.meta,
                artifact_state: "remote_failed",
                artifact_state_reason: reason,
              }),
            );
          }
          const readMeta = async () =>
            JSON.parse(await readFile(common.metaPath, "utf8")) as typeof materialized.meta;
          const api = vi.spyOn(glab, "runGlabApiJson");
          if (gitlab) {
            const mr = {
              iid: 6947,
              state: "opened",
              source_project_id: 1,
              source_branch: branch,
              target_branch: "main",
              sha: head,
            };
            api.mockImplementation(({ endpoint }) => {
              if (endpoint.includes("/merge_requests?"))
                return Promise.resolve([mr, { ...mr, iid: 6948 }]);
              if (endpoint.endsWith("/merge_requests/6947")) return Promise.resolve(mr);
              return Promise.resolve({ id: 1 });
            });
          } else {
            const title = await readFile(common.githubTitlePath, "utf8");
            const record = {
              number: 6947,
              state: "open",
              head: { ref: branch, sha: head },
              base: { ref: "main" },
              title: title.trim(),
              body: await readFile(common.githubBodyPath, "utf8"),
            };
            const rows = phase === "unique" ? [record] : [record, { ...record, number: 6948 }];
            const script = path.join(root, ".git", "lookup.cjs");
            await writeFile(
              script,
              `const rows = ${JSON.stringify(rows)};
            console.log(JSON.stringify(process.argv.some(arg => arg.endsWith("/pulls/6947")) ? rows[0] : rows));`,
            );
            vi.stubEnv("AGENTPLANE_GH_BIN", process.execPath);
            vi.stubEnv("AGENTPLANE_GH_ARGS", JSON.stringify([script]));
          }
          mocks.syncPrArtifacts
            .mockReset()
            .mockImplementation(async (opts: Parameters<typeof runPrOpenSync>[1]) => ({
              ...(await runPrOpenSync({ ...common, existingMeta: await readMeta() }, opts)),
              prDir: dir,
              resolved: common.resolved,
            }));
          const result = await cmdPrOpen({
            ctx,
            cwd: root,
            taskId,
            author: "CODER",
            quiet: true,
          }).catch((error: unknown) => error);
          const saved = await readMeta();
          expect(create).not.toHaveBeenCalled();
          expect(lookup).toHaveBeenCalled();
          if (gitlab || phase === "ordinary") {
            for (const [request] of lookup.mock.calls)
              expect.soft(request).not.toHaveProperty("requireUnique");
          }
          if (gitlab || phase === "ambiguous") {
            expect.soft(saved.pr_number).toBeUndefined();
            expect.soft(saved.artifact_state_reason).toBe(reason);
            expect(result).toBeInstanceOf(Error);
            expect(saved.artifact_state).toBe("remote_failed");
            if (gitlab) {
              expect(
                api.mock.calls.filter(([call]) => call.endpoint.includes("/merge_requests?")),
              ).toHaveLength(2);
              expect(api.mock.calls.every(([call]) => (call.method ?? "GET") === "GET")).toBe(true);
            } else {
              expect(mocks.syncPrArtifacts).toHaveBeenCalledTimes(1);
              expect(mocks.maybeAutoCommitTaskPrArtifacts).not.toHaveBeenCalled();
            }
          } else {
            expect(result).toBe(0);
            expect(saved.pr_number).toBe(6947);
            expect(saved.artifact_state_reason).toBeUndefined();
          }
          return;
        }
        if (phase.startsWith("uncertain"))
          common.existingMeta = {
            ...materialized.meta,
            artifact_state: "remote_failed",
            artifact_state_reason:
              "GitHub create outcome uncertain; reconcile before another attempt",
          };
        observe.mockClear();
        const actualAutoCommit = await vi.importActual<typeof AutoCommit>(
          "./internal/auto-commit.js",
        );
        mocks.preparePrPublication.mockImplementation(actualAutoCommit.preparePrPublication);
        const binding = await actualAutoCommit.preparePrPublication({
          gitRoot: root,
          branch,
          expectedHead: head,
          artifactDirectory: dir,
        });
        const outcome = await runPrOpenSync(common, {
          remoteMode: "auto",
          beforeWrite: binding,
        }).catch((error: unknown) => error);
        expect(observe).toHaveBeenCalledTimes(1);
        expect(writes, "provider writes must remain zero after HEAD drift").toBe(0);
        expect(create).toHaveBeenCalledTimes(phase.startsWith("uncertain") ? 0 : 1);
        expect(outcome).toBeInstanceOf(Error);
      } finally {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});
