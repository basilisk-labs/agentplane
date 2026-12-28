import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";
import { parseTaskReadme, renderTaskReadme } from "@agentplaneorg/core/tasks";

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = path.resolve(process.cwd(), "scripts/release-task-evidence.mjs");

const roots: string[] = [];

async function git(cwd: string, args: string[]) {
  await execFileAsync("git", args, {
    cwd,
    env: process.env,
    maxBuffer: 20 * 1024 * 1024,
  });
}

async function initRepo() {
  const root = await mkdtemp(path.join(tmpdir(), "agentplane-release-task-evidence-"));
  roots.push(root);
  await git(root, ["init", "-b", "main"]);
  await git(root, ["config", "user.name", "agentplane-test"]);
  await git(root, ["config", "user.email", "agentplane-test@example.com"]);
  return root;
}

async function commitAll(root: string, message: string) {
  await git(root, ["add", "."]);
  await git(root, ["commit", "--no-verify", "-m", message]);
  const result = await execFileAsync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    env: process.env,
  });
  return String(result.stdout ?? "").trim();
}

async function writeTaskReadme(
  root: string,
  taskId: string,
  opts: {
    verificationState?: "pending" | "ok" | "needs_rework";
    verificationUpdatedAt?: string | null;
    verificationUpdatedBy?: string | null;
    verificationNote?: string | null;
    verificationText?: string;
    docUpdatedAt?: string;
    title?: string;
    description?: string;
    tags?: string[];
    taskKind?: string;
    mutationScope?: string;
  } = {},
) {
  const readmePath = path.join(root, ".agentplane", "tasks", taskId, "README.md");
  await mkdir(path.dirname(readmePath), { recursive: true });
  const verificationText =
    opts.verificationText ??
    ["<!-- BEGIN VERIFICATION RESULTS -->", "<!-- END VERIFICATION RESULTS -->"].join("\n");
  const docUpdatedAt = opts.docUpdatedAt ?? "2026-04-19T00:00:00.000Z";
  const verificationState = opts.verificationState ?? "pending";
  const body = [
    "## Summary",
    "",
    "Release task summary",
    "",
    "## Scope",
    "",
    "scope",
    "",
    "## Plan",
    "",
    "plan",
    "",
    "## Verify Steps",
    "",
    "1. verify",
    "",
    "## Verification",
    "",
    verificationText,
    "",
    "## Rollback Plan",
    "",
    "rollback",
    "",
    "## Findings",
    "",
  ].join("\n");
  const text = renderTaskReadme(
    {
      id: taskId,
      title: opts.title ?? "Release task",
      status: "DONE",
      priority: "high",
      owner: "CODER",
      revision: 1,
      origin: { system: "manual" },
      depends_on: [],
      tags: opts.tags ?? ["release"],
      ...(opts.taskKind ? { task_kind: opts.taskKind } : {}),
      ...(opts.mutationScope ? { mutation_scope: opts.mutationScope } : {}),
      verify: [],
      plan_approval: {
        state: "approved",
        updated_at: "2026-04-19T00:00:00.000Z",
        updated_by: "ORCHESTRATOR",
        note: null,
      },
      verification: {
        state: verificationState,
        attempts: 2,
        updated_at: opts.verificationUpdatedAt ?? null,
        updated_by: opts.verificationUpdatedBy ?? null,
        note: opts.verificationNote ?? null,
      },
      comments: [],
      events: [],
      doc_version: 3,
      doc_updated_at: docUpdatedAt,
      doc_updated_by: "CODER",
      description: opts.description ?? "release task",
      sections: {
        Summary: "Release task summary",
        Scope: "scope",
        Plan: "plan",
        "Verify Steps": "1. verify",
        Verification: verificationText,
        "Rollback Plan": "rollback",
        Findings: "",
      },
      id_source: "generated",
    },
    body,
  );
  await writeFile(readmePath, text, "utf8");
  return readmePath;
}

async function writePublishResult(root: string, payload: unknown) {
  const filePath = path.join(root, ".agentplane", ".release", "publish", "publish-result.json");
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return filePath;
}

function evidence(root: string, receipt: string, command: "prepare" | "apply", target: string) {
  const flag = command === "prepare" ? "--release-sha" : "--task-id";
  return execFileAsync(
    "bun",
    [SCRIPT_PATH, command, flag, target, "--publish-result", receipt, "--repo", "example/repo"],
    { cwd: root },
  );
}

function buildPublishResult(sha: string, success = true) {
  return {
    success,
    reasonCode: success ? "publish_succeeded" : "publish_incomplete",
    message: success ? "ok" : "not ok",
    sha,
    version: "0.3.15",
    tag: "v0.3.15",
    packages: {
      core: {
        alreadyPublished: false,
        stepOutcome: "success",
        published: true,
        source: "published_in_run",
      },
      recipes: {
        alreadyPublished: false,
        stepOutcome: "success",
        published: true,
        source: "published_in_run",
      },
      cli: {
        alreadyPublished: true,
        stepOutcome: "skipped",
        published: true,
        source: "preexisting",
      },
    },
    checks: {
      npmSmoke: { passed: true, outcome: "success" },
      tag: { ensured: true, outcome: "success", existed: false },
      githubRelease: { created: true, outcome: "success" },
      ghcr: { published: true, outcome: "success" },
    },
    external: {
      modules: [
        {
          name: "homebrew",
          repository: "basilisk-labs/homebrew-tap",
          status: "published",
          prUrl: "https://github.com/basilisk-labs/homebrew-tap/pull/33",
          verification: { sha: "2ae08ed63588331b54b35676817f88bf3754b356" },
        },
      ],
    },
    failures: [],
    job: {
      workflow: "Publish to npm",
      runId: "24628440381",
      runAttempt: "1",
      eventName: "workflow_run",
    },
  };
}

afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (!root) continue;
    await rm(root, { recursive: true, force: true });
  }
});

describe("release-task-evidence script", () => {
  it("prepares a deterministic follow-up PR payload for a successful release task commit", async () => {
    const root = await initRepo();
    const taskId = "202604191130-JWBEB7";
    await writeTaskReadme(root, taskId);
    const releaseSha = await commitAll(root, "release v0.3.15");
    const publishResultPath = await writePublishResult(root, buildPublishResult(releaseSha));

    const result = await execFileAsync(
      "bun",
      [
        SCRIPT_PATH,
        "prepare",
        "--release-sha",
        releaseSha,
        "--publish-result",
        publishResultPath,
        "--repo",
        "basilisk-labs/agentplane",
      ],
      { cwd: root, env: process.env },
    );

    const payload = JSON.parse(String(result.stdout ?? "")) as {
      actionable: boolean;
      task_id: string;
      closure_branch: string;
      pr_title: string;
      pr_body: string;
      next_development_version: string;
    };

    expect(payload.actionable).toBe(true);
    expect(payload.task_id).toBe(taskId);
    expect(payload.closure_branch).toBe(`task-close/${taskId}/${releaseSha.slice(0, 12)}-publish`);
    expect(payload.pr_title).toBe(
      `task-evidence: Record publish evidence and open 0.3.16-beta.1 [${taskId}]`,
    );
    expect(payload.next_development_version).toBe("0.3.16-beta.1");
    expect(payload.pr_body).toContain("v0.3.15");
    expect(payload.pr_body).toContain("Next development version: `0.3.16-beta.1`");
    expect(payload.pr_body).toContain("## Source");
    expect(payload.pr_body).toContain("## Scope");
    expect(payload.pr_body).toContain("atomically opens the next patch development line");
  });

  it("reads quoted CRLF close branch prefix from WORKFLOW frontmatter", async () => {
    const root = await initRepo();
    await mkdir(path.join(root, ".agentplane"), { recursive: true });
    await writeFile(
      path.join(root, ".agentplane", "WORKFLOW.md"),
      [
        "---",
        "workflow:",
        "  mode: branch_pr",
        "branch:",
        '  task_close_prefix: "agents/task-close"',
        "---",
        "",
      ].join("\r\n"),
      "utf8",
    );
    const taskId = "202604191130-JWBEB7";
    await writeTaskReadme(root, taskId);
    const releaseSha = await commitAll(root, "release v0.3.15");
    const publishResultPath = await writePublishResult(root, buildPublishResult(releaseSha));

    const result = await execFileAsync(
      "bun",
      [
        SCRIPT_PATH,
        "prepare",
        "--release-sha",
        releaseSha,
        "--publish-result",
        publishResultPath,
        "--repo",
        "basilisk-labs/agentplane",
      ],
      { cwd: root, env: process.env },
    );

    const payload = JSON.parse(String(result.stdout ?? "")) as {
      closure_branch: string;
    };
    expect(payload.closure_branch).toBe(
      `agents/task-close/${taskId}/${releaseSha.slice(0, 12)}-publish`,
    );
  });

  it("prepares evidence for a branch_pr merge commit that carries the release task README", async () => {
    const root = await initRepo();
    await writeFile(path.join(root, "README.md"), "# fixture\n");
    await commitAll(root, "seed main");
    await git(root, ["switch", "-c", "task/202604191130-JWBEB7/release"]);
    const taskId = "202604191130-JWBEB7";
    await writeTaskReadme(root, taskId);
    await commitAll(root, "release task artifacts");
    await git(root, ["switch", "main"]);
    await writeTaskReadme(root, "202604191131-OTHER1");
    await commitAll(root, "other task landed before merge");
    await git(root, [
      "merge",
      "--no-ff",
      "task/202604191130-JWBEB7/release",
      "-m",
      "Merge pull request #123 from basilisk-labs/task/202604191130-JWBEB7/release",
    ]);
    const { stdout: shaStdout } = await execFileAsync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      env: process.env,
    });
    const releaseSha = shaStdout.trim();
    const publishResultPath = await writePublishResult(root, buildPublishResult(releaseSha));

    const result = await execFileAsync(
      "bun",
      [
        SCRIPT_PATH,
        "prepare",
        "--release-sha",
        releaseSha,
        "--publish-result",
        publishResultPath,
        "--repo",
        "basilisk-labs/agentplane",
      ],
      { cwd: root, env: process.env },
    );

    const payload = JSON.parse(String(result.stdout ?? "")) as {
      actionable: boolean;
      task_id: string;
    };

    expect(payload.actionable).toBe(true);
    expect(payload.task_id).toBe(taskId);
  }, 60_000);

  it.each([
    ["historical description", "Release 0.3.9", ["release-0.3.9"], "release", false],
    ["description alone on a touched task", "Publish patch", ["release"], "release", true],
    ["incidental tag", "Publish patch", ["roadmap-0.3.15"], "release", false],
    ["unrelated commit", "Update docs", ["release", "v0.3.15"], "code", true],
    ["different release", "Release 0.3.14", ["release"], "release", true],
    ["prerelease", "Release v0.3.15-beta.1", ["release"], "release", true],
    ["conflicting tag", "Release v0.3.14", ["release-0.3.15"], "release", true],
  ] as const)("refuses evidence attribution for %s", async (_, title, tags, kind, touched) => {
    const root = await initRepo();
    const id = "202604191130-OLDREL";
    const file = await writeTaskReadme(root, id, {
      title,
      tags: [...tags],
      taskKind: kind,
      mutationScope: kind,
      description: "Historical plan covers 0.3.10 through 0.3.15.",
    });
    const before = await readFile(file, "utf8");
    if (!touched) await commitAll(root, "previous release");
    await writeFile(path.join(root, "README.md"), "release");
    const sha = await commitAll(root, "publish");
    const receipt = await writePublishResult(root, buildPublishResult(sha));
    const failure = evidence(root, receipt, "prepare", sha);
    await expect(failure).rejects.toMatchObject({ code: 1 });
    const { stdout, stderr } = await failure.catch(
      (error: { stdout: string; stderr: string }) => error,
    );
    expect(stderr).toContain("no matching DONE release task");
    expect(JSON.parse(stdout)).toMatchObject({
      actionable: false,
      task_id: null,
      readme_path: null,
      closure_branch: null,
    });
    await expect(evidence(root, receipt, "apply", id)).rejects.toThrow(/does not match/);
    expect(await readFile(file, "utf8")).toBe(before);
  });

  it.each([
    ["Publish v0.3.15", ["release"]],
    ["Publish patch", ["release-0.3.15"]],
  ] as const)("resolves a unique release from %s without a task diff", async (title, tags) => {
    const root = await initRepo();
    const id = "202604191130-NEWREL";
    await writeTaskReadme(root, id, { title, tags: [...tags], taskKind: "release" });
    await commitAll(root, "release task");
    await writeFile(path.join(root, "README.md"), "release");
    const sha = await commitAll(root, "publish");
    const receipt = await writePublishResult(root, buildPublishResult(sha));
    const { stdout } = await evidence(root, receipt, "prepare", sha);
    expect(JSON.parse(stdout)).toMatchObject({ actionable: true, task_id: id });
  });

  it.each([
    [
      "202608041057-WZRXEX",
      "0.7.2",
      "Disambiguate hosted release evidence task selection",
      "pre-merge closure",
    ],
    [
      "202608041322-M26FS0",
      "0.7.3",
      "Stabilize hosted release evidence closeout",
      "refresh task artifacts after commit",
    ],
  ])(
    "binds unversioned release task %s through its release commit",
    async (id, version, title, action) => {
      const root = await initRepo();
      const file = await writeTaskReadme(root, id, {
        title,
        taskKind: "release",
        mutationScope: "release",
        description: "Historical comparison with v0.7.1.",
      });
      const sha = await commitAll(root, `🧩 ${id.split("-")[1]} task: ${action}`);
      const receipt = await writePublishResult(root, {
        ...buildPublishResult(sha),
        version,
        tag: `v${version}`,
      });
      const { stdout } = await evidence(root, receipt, "prepare", sha);
      expect(JSON.parse(stdout)).toMatchObject({ actionable: true, task_id: id });
      await evidence(root, receipt, "apply", id);
      expect(await readFile(file, "utf8")).toContain(`Hosted publish confirmed for v${version}.`);
    },
  );

  it("rejects an unrelated release task added after the published SHA", async () => {
    const root = await initRepo();
    await writeFile(path.join(root, "README.md"), "published");
    const sha = await commitAll(root, "publish");
    const id = "202604191130-NEWREL";
    const file = await writeTaskReadme(root, id, { taskKind: "release", title: "Publish patch" });
    const later = await commitAll(root, "NEWREL task: closure");
    const before = await readFile(file, "utf8");
    const receipt = await writePublishResult(root, buildPublishResult(sha));
    await expect(evidence(root, receipt, "prepare", later)).rejects.toThrow(
      /Release SHA does not match/,
    );
    await expect(evidence(root, receipt, "apply", id)).rejects.toThrow(/does not match/);
    expect(await readFile(file, "utf8")).toBe(before);
  });

  it("ignores a version-matched code task that only carries release tags", async () => {
    const root = await initRepo();
    const releaseTaskId = "202604191130-RELEASE";
    await writeTaskReadme(root, releaseTaskId, {
      title: "Prepare and publish patch release v0.3.15",
      tags: ["patch-0.3.15", "release"],
      taskKind: "release",
      mutationScope: "release",
    });
    await commitAll(root, "merge release task");
    await writeTaskReadme(root, "202604191131-UNRELATED", {
      title: "Enforce v0.3.15 release dependency closure",
      tags: ["release", "v0.3.15"],
      taskKind: "code",
      mutationScope: "code",
    });
    const releaseSha = await commitAll(root, "close unrelated task before publish");
    const publishResultPath = await writePublishResult(root, buildPublishResult(releaseSha));

    const result = await execFileAsync(
      "bun",
      [
        SCRIPT_PATH,
        "prepare",
        "--release-sha",
        releaseSha,
        "--publish-result",
        publishResultPath,
        "--repo",
        "basilisk-labs/agentplane",
      ],
      { cwd: root, env: process.env },
    );

    const payload = JSON.parse(String(result.stdout ?? "")) as {
      actionable: boolean;
      task_id: string;
    };
    expect(payload.actionable).toBe(true);
    expect(payload.task_id).toBe(releaseTaskId);
  });

  it("prefers the release task touched by the exact release commit when the version registry is ambiguous", async () => {
    const root = await initRepo();
    await writeTaskReadme(root, "202604191130-QUALIFY", {
      title: "Qualify release v0.3.15",
      tags: ["v0.3.15", "release"],
      taskKind: "release",
      mutationScope: "release",
    });
    await commitAll(root, "record release qualification");

    const publishTaskId = "202604191131-PUBLISH";
    await writeTaskReadme(root, publishTaskId, {
      title: "Publish release v0.3.15",
      tags: ["v0.3.15", "release"],
      taskKind: "release",
      mutationScope: "release",
    });
    await commitAll(root, "record publish task");
    const reviewPath = path.join(root, ".agentplane", "tasks", publishTaskId, "pr", "review.md");
    await mkdir(path.dirname(reviewPath), { recursive: true });
    await writeFile(reviewPath, "# Release review\n", "utf8");
    const releaseSha = await commitAll(root, "refresh publish task artifacts");
    const publishResultPath = await writePublishResult(root, buildPublishResult(releaseSha));

    const result = await execFileAsync(
      "bun",
      [
        SCRIPT_PATH,
        "prepare",
        "--release-sha",
        releaseSha,
        "--publish-result",
        publishResultPath,
        "--repo",
        "basilisk-labs/agentplane",
      ],
      { cwd: root, env: process.env },
    );

    const payload = JSON.parse(String(result.stdout ?? "")) as {
      actionable: boolean;
      task_id: string;
    };
    expect(payload.actionable).toBe(true);
    expect(payload.task_id).toBe(publishTaskId);
  });

  it("ignores a prior-release evidence task touched beside the current release task", async () => {
    const root = await initRepo();
    const priorTaskId = "202604191130-PRIOR";
    await writeTaskReadme(root, priorTaskId, {
      title: "Publish release v0.3.14",
      tags: ["v0.3.14", "release"],
      taskKind: "release",
      mutationScope: "release",
    });
    await commitAll(root, "record prior release task");

    await writeTaskReadme(root, priorTaskId, {
      title: "Publish release v0.3.14",
      tags: ["v0.3.14", "release"],
      taskKind: "release",
      mutationScope: "release",
      verificationText: "Hosted publish confirmed for v0.3.14.",
    });
    const currentTaskId = "202604191131-CURRENT";
    await writeTaskReadme(root, currentTaskId, {
      title: "Publish release v0.3.15",
      tags: ["v0.3.15", "release"],
      taskKind: "release",
      mutationScope: "release",
    });
    const releaseSha = await commitAll(root, "publish v0.3.15 and recover v0.3.14 evidence");
    const publishResultPath = await writePublishResult(root, buildPublishResult(releaseSha));

    const result = await execFileAsync(
      "bun",
      [
        SCRIPT_PATH,
        "prepare",
        "--release-sha",
        releaseSha,
        "--publish-result",
        publishResultPath,
        "--repo",
        "basilisk-labs/agentplane",
      ],
      { cwd: root, env: process.env },
    );

    const payload = JSON.parse(String(result.stdout ?? "")) as {
      actionable: boolean;
      task_id: string;
    };
    expect(payload.actionable).toBe(true);
    expect(payload.task_id).toBe(currentTaskId);
  });

  it("refuses ambiguous version-matched release tasks instead of attributing publish evidence", async () => {
    const root = await initRepo();
    for (const taskId of ["202604191130-RELEASE", "202604191131-RELEASE"]) {
      await writeTaskReadme(root, taskId, {
        title: "Prepare and publish patch release v0.3.15",
        tags: ["patch-0.3.15", "release"],
        taskKind: "release",
      });
    }
    const releaseSha = await commitAll(root, "ambiguous release tasks");
    const publishResultPath = await writePublishResult(root, buildPublishResult(releaseSha));

    let stdout = "";
    try {
      await execFileAsync(
        "bun",
        [
          SCRIPT_PATH,
          "prepare",
          "--release-sha",
          releaseSha,
          "--publish-result",
          publishResultPath,
          "--repo",
          "basilisk-labs/agentplane",
        ],
        { cwd: root, env: process.env },
      );
    } catch (error) {
      stdout = String((error as { stdout?: string }).stdout ?? "");
    }

    const payload = JSON.parse(stdout) as { actionable: boolean; reason: string };
    expect(payload.actionable).toBe(false);
    expect(payload.reason).toContain("multiple DONE release tasks match v0.3.15");
    await expect(
      evidence(root, publishResultPath, "apply", "202604191130-RELEASE"),
    ).rejects.toThrow(/does not match/);
  });

  it("marks prepare as non-actionable when publish-result is incomplete", async () => {
    const root = await initRepo();
    const taskId = "202604191130-JWBEB7";
    await writeTaskReadme(root, taskId);
    const releaseSha = await commitAll(root, "release v0.3.15");
    const publishResultPath = await writePublishResult(root, buildPublishResult(releaseSha, false));

    let stdout = "";
    try {
      await execFileAsync(
        "bun",
        [
          SCRIPT_PATH,
          "prepare",
          "--release-sha",
          releaseSha,
          "--publish-result",
          publishResultPath,
          "--repo",
          "basilisk-labs/agentplane",
        ],
        { cwd: root, env: process.env },
      );
    } catch (error) {
      stdout = String((error as { stdout?: string }).stdout ?? "");
    }

    const payload = JSON.parse(stdout) as { actionable: boolean; reason: string };
    expect(payload.actionable).toBe(false);
    expect(payload.reason).toContain("publish-result is not successful");
  });

  it("writes hosted publish evidence into the release task README", async () => {
    const root = await initRepo();
    const taskId = "202604191130-JWBEB7";
    const readmePath = await writeTaskReadme(root, taskId, {
      verificationState: "ok",
      verificationUpdatedAt: "2026-04-19T10:00:00.000Z",
      verificationUpdatedBy: "TESTER",
      verificationNote: "Candidate verification passed.",
      verificationText: [
        "<!-- BEGIN VERIFICATION RESULTS -->",
        "### Candidate validation",
        "",
        "- State: ok",
        "- Note: Candidate checks passed.",
        "<!-- END VERIFICATION RESULTS -->",
      ].join("\n"),
    });
    const releaseSha = await commitAll(root, "seed release task");
    const publishResultPath = await writePublishResult(root, buildPublishResult(releaseSha));

    const result = await execFileAsync(
      "bun",
      [
        SCRIPT_PATH,
        "apply",
        "--task-id",
        taskId,
        "--publish-result",
        publishResultPath,
        "--repo",
        "basilisk-labs/agentplane",
        "--author",
        "DEUS",
        "--at",
        "2026-04-19T12:00:00.000Z",
      ],
      { cwd: root, env: process.env },
    );

    const payload = JSON.parse(String(result.stdout ?? "")) as { changed: boolean };
    const updated = await readFile(readmePath, "utf8");

    expect(payload.changed).toBe(true);
    expect(updated).toContain("Candidate checks passed.");
    expect(updated).toContain("<!-- BEGIN HOSTED PUBLISH EVIDENCE -->");
    expect(updated).toContain("### Hosted publish");
    expect(updated).toContain("Hosted publish confirmed for v0.3.15.");
    expect(updated).toContain(
      "release_url: https://github.com/basilisk-labs/agentplane/releases/tag/v0.3.15",
    );
    expect(updated).toContain(
      "publish_run: https://github.com/basilisk-labs/agentplane/actions/runs/24628440381",
    );
    expect(updated).toContain("ghcr: published");
    expect(updated).toContain(
      "external_homebrew: published | basilisk-labs/homebrew-tap | 2ae08ed63588331b54b35676817f88bf3754b356 | https://github.com/basilisk-labs/homebrew-tap/pull/33",
    );
    expect(updated).toContain("attempts: 2");
    expect(updated).toContain('updated_by: "DEUS"');
    expect(updated).toContain('state: "ok"');
    expect(parseTaskReadme(updated).frontmatter.verification).toEqual({
      state: "ok",
      attempts: 2,
      updated_at: "2026-04-19T10:00:00.000Z",
      updated_by: "TESTER",
      note: "Candidate verification passed.",
    });

    const repeated = await execFileAsync(
      "bun",
      [
        SCRIPT_PATH,
        "apply",
        "--task-id",
        taskId,
        "--publish-result",
        publishResultPath,
        "--repo",
        "basilisk-labs/agentplane",
        "--author",
        "DEUS",
        "--at",
        "2026-04-19T12:00:00.000Z",
      ],
      { cwd: root, env: process.env },
    );
    const repeatedPayload = JSON.parse(String(repeated.stdout ?? "")) as { changed: boolean };
    const repeatedReadme = await readFile(readmePath, "utf8");
    expect(repeatedPayload.changed).toBe(false);
    expect(repeatedReadme.match(/BEGIN HOSTED PUBLISH EVIDENCE/gu)).toHaveLength(2);
  });

  it("does not turn hosted publication into a task verification record", async () => {
    const root = await initRepo();
    const taskId = "202604191131-PENDING";
    const readmePath = await writeTaskReadme(root, taskId, {
      verificationState: "pending",
    });
    const releaseSha = await commitAll(root, "seed pending release task");
    const publishResultPath = await writePublishResult(root, buildPublishResult(releaseSha));

    await execFileAsync(
      "bun",
      [
        SCRIPT_PATH,
        "apply",
        "--task-id",
        taskId,
        "--publish-result",
        publishResultPath,
        "--repo",
        "basilisk-labs/agentplane",
        "--author",
        "DEUS",
        "--at",
        "2026-04-19T12:00:00.000Z",
      ],
      { cwd: root, env: process.env },
    );

    const updated = parseTaskReadme(await readFile(readmePath, "utf8")).frontmatter;
    expect(updated.verification).toEqual({
      state: "pending",
      attempts: 2,
      updated_at: null,
      updated_by: null,
      note: null,
    });
    expect(updated.sections?.Verification).toContain("Hosted publish confirmed for v0.3.15.");
  });

  it("audits only scoped recent DONE tasks with closure evidence and pending verification", async () => {
    const root = await initRepo();
    await writeTaskReadme(root, "202604280001-NEWBAD", {
      docUpdatedAt: "2026-04-28T12:00:00.000Z",
      verificationText: [
        "<!-- BEGIN VERIFICATION RESULTS -->",
        "- State: ok",
        "- Note: Hosted publish confirmed for v0.3.15.",
        "<!-- END VERIFICATION RESULTS -->",
      ].join("\n"),
    });
    await writeTaskReadme(root, "202604200001-LEGACY", {
      docUpdatedAt: "2026-04-20T12:00:00.000Z",
      verificationText: [
        "<!-- BEGIN VERIFICATION RESULTS -->",
        "- State: ok",
        "- Note: Hosted publish confirmed for v0.3.14.",
        "<!-- END VERIFICATION RESULTS -->",
      ].join("\n"),
    });
    await writeTaskReadme(root, "202604280002-NEWOK", {
      docUpdatedAt: "2026-04-28T13:00:00.000Z",
      verificationState: "ok",
      verificationText: [
        "<!-- BEGIN VERIFICATION RESULTS -->",
        "- State: ok",
        "- Note: Hosted publish confirmed for v0.3.16.",
        "<!-- END VERIFICATION RESULTS -->",
      ].join("\n"),
    });

    let stdout = "";
    try {
      await execFileAsync(
        "bun",
        [
          SCRIPT_PATH,
          "audit",
          "--since",
          "2026-04-28T00:00:00.000Z",
          "--tasks-dir",
          path.join(root, ".agentplane", "tasks"),
        ],
        { cwd: root, env: process.env },
      );
    } catch (error) {
      stdout = String((error as { stdout?: string }).stdout ?? "");
    }

    const payload = JSON.parse(stdout) as {
      ok: boolean;
      violations: { task_id: string; verification_state: string }[];
    };
    expect(payload.ok).toBe(false);
    expect(payload.violations).toEqual([
      {
        task_id: "202604280001-NEWBAD",
        readme_path: path.join(root, ".agentplane", "tasks", "202604280001-NEWBAD", "README.md"),
        doc_updated_at: "2026-04-28T12:00:00.000Z",
        verification_state: "pending",
      },
    ]);
  });
});
