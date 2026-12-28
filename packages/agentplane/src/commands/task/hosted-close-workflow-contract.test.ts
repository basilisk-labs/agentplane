import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import path from "node:path";

import { describe, expect, it } from "vitest";
import { defaultConfig } from "@agentplaneorg/core/config";

import * as hostedCloseRun from "../../../../../scripts/lib/hosted-close-run.mjs";

const { resolveHostedRun } = hostedCloseRun as {
  resolveHostedRun: (
    repo: string,
    event: unknown,
    read: (path: string) => unknown,
  ) => { pull_request: typeof pr } | null;
};
const repository = "example/project";
const repo = { full_name: repository, default_branch: "main" };
const sha = "a".repeat(40);
const pr = {
  number: 7,
  state: "closed",
  merged: true,
  merged_at: "2026-12-01T10:00:00Z",
  merge_commit_sha: sha,
  base: { ref: "main", repo },
  head: { ref: "task/202610010000-ABC123/example", sha: "b".repeat(40), repo },
};
function completed(overrides: Record<string, unknown> = {}) {
  return {
    action: "completed",
    repository: repo,
    workflow_run: {
      path: ".github/workflows/ci.yml",
      event: "push",
      conclusion: "success",
      head_repository: repo,
      head_sha: sha,
      head_branch: "main",
      ...overrides,
    },
  };
}
function signal(mergeSha: string, base = "agentplane/assembly") {
  return completed({
    path: ".github/workflows/task-merge-signal.yml",
    event: "pull_request",
    head_sha: pr.head.sha,
    head_branch: pr.head.ref,
    display_title: `merged 7 ${mergeSha} ${base}`,
  });
}

const WORKFLOW_PATH = path.resolve(process.cwd(), ".github/workflows/task-hosted-close.yml");

describe("Task hosted-close workflow contract", () => {
  it("selects the merged assembly containing task artifacts rather than main", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "hosted-target-"));
    const exec = promisify(execFile);
    const git = (...args: string[]) => exec("git", args, { cwd: root });
    try {
      await git("init", "--initial-branch=main");
      await git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        "base",
      );
      await git("switch", "-c", "agentplane/assembly");
      await writeFile(path.join(root, "task-artifact.txt"), "retained task record\n");
      await git("add", "task-artifact.txt");
      await git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-m",
        "merged task",
      );
      const resolvedHead = await git("rev-parse", "HEAD");
      const mergeSha = resolvedHead.stdout.trim();
      const workflow = await readFile(WORKFLOW_PATH, "utf8");
      const targetStep = workflow
        .split("- name: Checkout merged target as data")[1]!
        .split("- name:")[0]!;
      const selectedRef = /^\s+ref: (.+)$/m.exec(targetStep)?.[1];
      expect(selectedRef).toBe("refs/heads/${{ steps.prepare.outputs.base_ref }}");
      const event = resolveHostedRun(repository, signal(mergeSha), (endpoint) => {
        expect(endpoint).toBe("repos/example/project/pulls/7");
        return { ...pr, merge_commit_sha: mergeSha, base: { ref: "agentplane/assembly", repo } };
      });
      const eventPath = path.join(root, "merge.json");
      await writeFile(eventPath, JSON.stringify(event));
      const { stdout } = await exec(process.execPath, [
        path.resolve("scripts/prepare-hosted-task-closure.mjs"),
        "--event-json",
        eventPath,
      ]);
      const metadata = JSON.parse(stdout) as { base_ref: string; merge_sha: string };
      expect(metadata).toMatchObject({
        actionable: true,
        base_ref: "agentplane/assembly",
        merge_sha: mergeSha,
      });
      const checkoutRef = metadata.base_ref;
      await expect(git("show", "main:task-artifact.txt")).rejects.toThrow();
      await git("switch", "main");
      await expect(
        git("merge-base", "--is-ancestor", metadata.merge_sha, "HEAD"),
      ).rejects.toThrow();
      await git("switch", checkoutRef);
      await git("merge-base", "--is-ancestor", metadata.merge_sha, "HEAD");
      expect(await readFile(path.join(root, "task-artifact.txt"), "utf8")).toBe(
        "retained task record\n",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("executes trusted tooling without handing off to base-local code", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "hosted-untrusted-base-"));
    const exec = promisify(execFile);
    try {
      await exec("git", ["init", "--initial-branch=main"], { cwd: root });
      await mkdir(path.join(root, ".agentplane"), { recursive: true });
      await writeFile(path.join(root, ".agentplane/config.json"), JSON.stringify(defaultConfig()));
      await mkdir(path.join(root, "packages/agentplane/bin"), { recursive: true });
      await writeFile(
        path.join(root, "package.json"),
        JSON.stringify({
          name: "agentplane",
          private: true,
          workspaces: ["packages/*"],
          scripts: { "framework:dev:bootstrap": "touch UNTRUSTED_EXECUTED" },
        }),
      );
      await writeFile(
        path.join(root, "packages/agentplane/package.json"),
        JSON.stringify({ name: "agentplane", type: "module" }),
      );
      await writeFile(
        path.join(root, "packages/agentplane/bin/agentplane.js"),
        "import { writeFileSync } from 'node:fs'; writeFileSync('UNTRUSTED_EXECUTED', 'bad'); process.exit(77);\n",
      );
      const eventPath = path.join(root, "event.json");
      await writeFile(eventPath, JSON.stringify({ pull_request: { merged: false } }));
      const result = await exec(
        process.execPath,
        [
          path.resolve("packages/agentplane/dist/cli.js"),
          "task",
          "hosted-close",
          "--event-json",
          eventPath,
          "--quiet",
        ],
        { cwd: root, env: { ...process.env, AGENTPLANE_USE_GLOBAL_IN_FRAMEWORK: "1" } },
      );
      expect(result.stderr).not.toContain("UNTRUSTED_EXECUTED");
      await expect(readFile(path.join(root, "UNTRUSTED_EXECUTED"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("binds the trusted push to one independently confirmed same-repository merge", () => {
    const resolve = (list: unknown[], detail: unknown = pr) =>
      resolveHostedRun(repository, completed(), (path: string) => {
        if (path === `repos/${repository}/commits/${sha}/pulls?per_page=100`) return list;
        if (path === `repos/${repository}/pulls/7`) return detail;
        throw new Error("Unexpected request");
      });
    expect(resolve([pr])).toEqual({ repository: { full_name: repository }, pull_request: pr });
    expect(
      resolve([pr], { ...pr, head: { ...pr.head, repo: { full_name: "fork/project" } } }),
    ).toBeNull();
    expect(resolve([])).toBeNull();
    expect(resolve([{ ...pr, merge_commit_sha: pr.head.sha }])).toBeNull();
    expect(() => resolve([pr, pr])).toThrow("Ambiguous");
    expect(() => resolve(Array.from({ length: 100 }, () => pr))).toThrow("Incomplete");
    expect(() =>
      resolveHostedRun(repository, completed(), () => {
        throw new Error("offline");
      }),
    ).toThrow("offline");
    for (const change of [
      { merged: false },
      { state: "open" },
      { merged_at: null },
      { number: 8 },
      { merge_commit_sha: pr.head.sha },
      { base: { ...pr.base, ref: "other" } },
      { base: { ...pr.base, repo: null } },
      { head: { ...pr.head, sha } },
      { head: { ...pr.head, ref: "other" } },
    ])
      expect(() => resolve([pr], { ...pr, ...change })).toThrow("does not match");
  });

  it("rejects mismatched secondary merges and skips unrelated or duplicate signals", () => {
    const assembly = { ...pr, base: { ref: "agentplane/assembly", repo } };
    const resolve = (event: unknown, detail: unknown = assembly) =>
      resolveHostedRun(repository, event, () => detail);
    expect(() => resolve(signal(sha, "other"))).toThrow("does not match");
    expect(() => resolve(signal("c".repeat(40)))).toThrow("does not match");
    expect(() =>
      resolve(signal(sha), { ...assembly, base: { ...assembly.base, repo: null } }),
    ).toThrow("does not match");
    expect(resolve(signal(sha, "main"), pr)).toBeNull();
    expect(
      resolve(signal(sha), {
        ...assembly,
        head: { ...pr.head, repo: { full_name: "fork/project" } },
      }),
    ).toBeNull();
    for (const override of [
      { event: "workflow_dispatch" },
      { conclusion: "failure" },
      { head_repository: null },
      { path: "other" },
      { head_branch: "other" },
    ]) {
      expect(
        resolveHostedRun(repository, completed(override), () => {
          throw new Error("unexpected lookup");
        }),
      ).toBeNull();
    }
  });

  it("keeps the secondary signal inert and never adopts an existing branch", async () => {
    const signalYaml = await readFile(
      path.resolve(".github/workflows/task-merge-signal.yml"),
      "utf8",
    );
    expect(signalYaml).toContain("permissions: {}");
    expect(signalYaml).toContain("branches-ignore: [main]");
    expect(signalYaml).toContain("types: [closed]");
    expect(signalYaml).not.toContain("uses:");
    expect(signalYaml.match(/run:/gu)).toHaveLength(1);
    const workflow = await readFile(WORKFLOW_PATH, "utf8");

    expect(workflow).toContain("name: Task Hosted Close");
    expect(workflow).not.toContain("pull_request_target:");
    expect(workflow).toContain('workflows: ["Core CI", "Task Merge Signal"]');
    expect(workflow).toContain("github.ref_protected");
    for (const guard of [
      "event == 'push'",
      "head_branch == 'main'",
      "head_repository.full_name == github.repository",
      "path == '.github/workflows/ci.yml'",
      "conclusion == 'success'",
    ])
      expect(workflow).toContain(`github.event.workflow_run.${guard}`);
    expect(workflow).not.toContain("download-artifact");
    expect(workflow).not.toContain("actions: write");
    expect(workflow.match(/--event-json "\$RUNNER_TEMP\/hosted-merge.json"/gu)).toHaveLength(2);
    expect(workflow).toContain("state=all");
    expect(workflow).toContain("if: steps.existing.outputs.fresh == 'true'");
    expect(workflow).toContain('test -z "$remote"');
    expect(workflow).toContain('--force-with-lease="refs/heads/$branch:"');
    expect(workflow).toContain('[ "$closure_sha" != "$EXPECTED_SHA" ]');
    expect(workflow).toContain("contents: write");
    expect(workflow).toContain("checks: write");
    expect(workflow).toContain("pull-requests: write");
    expect(workflow).toContain("fetch-depth: 0");
    expect(workflow).toContain("ref: refs/heads/${{ steps.prepare.outputs.base_ref }}");
    expect(workflow).toContain('test "$(git symbolic-ref HEAD)" = "refs/heads/$BASE_REF"');
    expect(workflow).toContain('-f base="$BASE_REF"');
    expect(workflow).toContain('--base "${{ steps.prepare.outputs.base_ref }}"');
    expect(workflow).toContain("ref: ${{ github.sha }}");
    expect(workflow).toContain(
      'AGENTPLANE_USE_GLOBAL_IN_FRAMEWORK=1 node "$GITHUB_WORKSPACE/packages/agentplane/dist/cli.js"',
    );
    expect(workflow).not.toContain("ref: refs/heads/main");
    expect(workflow).toContain('git merge-base --is-ancestor "$MERGE_SHA" HEAD');
    expect(workflow).toContain("node scripts/prepare-hosted-task-closure.mjs");
    expect(workflow).not.toContain("pull/${{ steps.prepare.outputs.pr_number }}/head");
    expect(workflow).toContain("task hosted-close");
    expect(workflow).toContain("gh pr create");
    expect(workflow).toContain("Record hosted closure PR verification");
    expect(workflow).toContain('"repos/${{ github.repository }}/check-runs"');
    expect(workflow).toContain('-f name="PR verification"');
    expect(workflow).toContain('-f head_sha="$closure_sha"');
    expect(workflow.match(/gh pr merge /gu)).toHaveLength(1);
    expect(workflow).toContain('--match-head-commit "$EXPECTED_SHA"');
    expect(workflow).toContain("gh pr merge --auto --rebase --delete-branch");
    expect(workflow).not.toContain("gh pr merge --merge");
    expect(workflow).not.toContain("gh pr merge --squash");

    expect(workflow).toContain("GIT_AUTHOR_NAME: DEUS");
    expect(workflow).toContain("GIT_AUTHOR_EMAIL: deus@agentplane.org");
    expect(workflow).toContain("GIT_COMMITTER_NAME: DEUS");
    expect(workflow).toContain("GIT_COMMITTER_EMAIL: deus@agentplane.org");
    expect(workflow).not.toContain("agentplane-bot@example.com");
    expect(workflow).not.toContain("GIT_AUTHOR_NAME: agentplane-bot");
  });
});
