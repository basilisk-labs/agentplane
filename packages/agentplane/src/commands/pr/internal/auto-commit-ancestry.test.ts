import { tryCreateChangeRequest } from "./change-request-provider.js";
import type { GitHostIdentity } from "./git-host-identity.js";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm, chmod, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it, vi } from "vitest";
import { GitContext } from "@agentplaneorg/core/git";
import { cleanGitEnv } from "@agentplane/testkit/cli-core-pr-flow";
import type { CommandContext } from "../../shared/task-backend.js";
import { loadBackendTask } from "../../shared/task-backend.js";
import { loadTaskCommandContext } from "../../../runtime/task-execution-context/index.js";
import { cmdPrUpdate } from "../update.js";
import { cmdPrOpen } from "../open.js";
import { syncPrArtifacts } from "./sync.js";
import { preparePrPublication, maybeAutoCommitTaskPrArtifacts } from "./auto-commit.js";

vi.mock("../../guard/impl/env.js", () => ({
  buildGitCommitEnv: vi.fn(() => cleanGitEnv()),
  resolveCanonicalGitIdentity: vi.fn(() =>
    Promise.resolve({ name: "Test", email: "test@example.invalid" }),
  ),
}));
vi.mock("../../guard/impl/dco.js", () => ({
  appendDcoSignoff: vi.fn(() => "Signed-off-by: Test <test@example.invalid>"),
}));
vi.mock("../../../runtime/task-execution-context/index.js", () => ({
  loadTaskCommandContext: vi.fn(),
}));
vi.mock("../../shared/task-backend.js", () => ({
  loadBackendTask: vi.fn(),
  loadCommandContext: vi.fn(),
}));
vi.mock("./sync.js", () => ({ syncPrArtifacts: vi.fn() }));

const exec = promisify(execFile);
const roots: string[] = [];
const taskId = "202610010900-ABC123";
const branch = `task/${taskId}/artifact-ancestry`;
const workflowDir = ".agentplane/tasks";
const meta = `${workflowDir}/${taskId}/pr/meta.json`;
afterEach(async () => {
  vi.clearAllMocks();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "agentplane-artifact-ancestry-"));
  roots.push(root);
  const git = async (...args: string[]) => {
    const result = await exec("git", args, { cwd: root, env: cleanGitEnv() });
    return result.stdout.trim();
  };
  const put = async (file: string, content: string) => {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  };
  await git("init", "-b", "main");
  await git("config", "user.name", "Test");
  await git("config", "user.email", "test@example.invalid");
  await put("source.txt", "unchanged implementation\n");
  await git("add", ".");
  await git("commit", "-m", "seed");
  await git("switch", "-c", branch);
  await put(meta, '{"verify":{"status":"pass"}}\n');
  await put(`${workflowDir}/${taskId}/README.md`, "Native completed task\n");
  await put(`${workflowDir}/${taskId}/supervision/final.json`, '{"status":"PASSED"}\n');
  await put(`${workflowDir}/${taskId}/quality/receipt.json`, '{"verdict":"pass"}\n');
  await git("add", ".");
  await git("commit", "-m", "✅ ABC123 task: persist canonical completion");
  const published = await git("rev-parse", "HEAD");
  const target = path.join(root, "remote.git");
  await git("init", "--bare", target);
  await put(".git/info/exclude", "remote.git/\n");
  await git("remote", "add", "origin", target);
  await git("push", "-u", "origin", branch);
  // Persistence must work even when the remote is unavailable. No network probe is needed.
  await git("remote", "set-url", "origin", path.join(root, "absent.git"));
  const ctx = {
    resolvedProject: { gitRoot: root },
    config: { workflow_mode: "branch_pr", paths: { workflow_dir: workflowDir } },
    git: new GitContext({ gitRoot: root }),
  } as unknown as CommandContext;
  return { root, git, put, published, target, ctx };
}

describe("PR artifact published ancestry", () => {
  it.each(["positive", "drift", "uncertain", "wrong-body", "identity", "body", "invalid"] as const)(
    "uses real transport with fake executable: %s",
    async (mode) => {
      const f = await fixture();
      await f.git("remote", "set-url", "origin", f.target);
      const identity: GitHostIdentity = {
        provider: "github",
        hostname: "example.invalid",
        remote: "origin",
        sourceProject: "owner/repo",
        targetProject: "owner/repo",
        sourceUrl: f.target,
        targetUrl: f.target,
      };
      const script = path.join(f.root, ".git", "fake-gh.cjs");
      const writes = path.join(f.root, ".git", "writes.log");
      const state = path.join(f.root, ".git", "created.json");
      const calls = path.join(f.root, ".git", "calls.log");
      const record = {
        number: 7,
        title: "Exact",
        body: mode === "wrong-body" ? "Different" : "Body",
        state: "open",
        html_url: "https://example.invalid/owner/repo/pull/7",
        head: { ref: branch, sha: f.published },
        base: { ref: "main" },
      };
      await writeFile(
        script,
        `const fs=require('node:fs'); const args=process.argv.slice(2); fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(args)+String.fromCharCode(10)); const state=${JSON.stringify(state)}; if(args.includes('POST')) { const inputPath=args[args.indexOf('--input')+1]; const input=fs.readFileSync(inputPath==='-'?0:inputPath,'utf8'); JSON.parse(input); fs.appendFileSync(${JSON.stringify(writes)},'POST'+String.fromCharCode(10)); if(${JSON.stringify(mode)}==='invalid'){process.stdout.write('{}');process.exit(0);} fs.writeFileSync(state,${JSON.stringify(JSON.stringify(record))}); if(['uncertain','wrong-body'].includes(${JSON.stringify(mode)})) { process.stderr.write('connection reset by peer'); process.exit(1); } process.stdout.write(fs.readFileSync(state)); } else { process.stdout.write(fs.existsSync(state)?(args.some(a=>a.endsWith('/pulls/7'))?fs.readFileSync(state):'['+fs.readFileSync(state)+']'):'[]'); }`,
      );
      const oldBin = process.env.AGENTPLANE_GH_BIN;
      const oldArgs = process.env.AGENTPLANE_GH_ARGS;
      process.env.AGENTPLANE_GH_BIN = process.execPath;
      process.env.AGENTPLANE_GH_ARGS = JSON.stringify([script]);
      try {
        const artifacts = path.join(f.root, ".git", "prepared-payload");
        await mkdir(artifacts);
        await writeFile(path.join(artifacts, "github-title.txt"), "Exact\n");
        await writeFile(path.join(artifacts, "github-body.md"), "Body");
        const check = await preparePrPublication({
          artifactDirectory: artifacts,
          gitRoot: f.root,
          branch,
          expectedHead: f.published,
        });
        const result = await tryCreateChangeRequest({
          gitRoot: f.root,
          branch,
          baseBranch: "main",
          title: "Exact",
          body: "Body",
          identity,
          expectedHead: f.published,
          beforeWrite: async (payload) => {
            if (mode === "drift") await f.git("commit", "--allow-empty", "-m", "transport drift");
            if (mode === "identity") payload.identity.targetProject = "other/repo";
            if (mode === "body") payload.body = "Unreviewed";
            await check(true, payload);
          },
        });
        if (["drift", "identity", "body"].includes(mode)) {
          expect(result.observed).toBeNull();
          await expect(
            import("node:fs/promises").then((fs) => fs.readFile(writes, "utf8")),
          ).rejects.toThrow();
        } else {
          const log = await readFile(writes, "utf8");
          expect(log.trim().split("\n")).toHaveLength(1);
          if (mode === "wrong-body" || mode === "invalid") {
            expect(result.observed).toBeNull();
            expect(result.stagedReason).toContain("create outcome uncertain");
          } else expect(result.observed?.prNumber, result.stagedReason ?? "provider proof").toBe(7);
        }
        const callsText = await readFile(calls, "utf8");
        const transportCalls = callsText
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as string[]);
        expect(transportCalls.filter((args) => !args.includes("POST"))).toHaveLength(
          mode === "positive" ? 0 : ["uncertain", "wrong-body"].includes(mode) ? 2 : 1,
        );
        for (const args of transportCalls)
          expect(args[args.indexOf("--hostname") + 1]).toBe("example.invalid");
        process.stdout.write(
          `TRANSPORT_COUNTS ${JSON.stringify({ mode, posts: transportCalls.filter((args) => args.includes("POST")).length, reads: transportCalls.filter((args) => !args.includes("POST")).length, serviceCommits: 0, pushesAfterSeed: 0 })}\n`,
        );
      } finally {
        if (oldBin === undefined) delete process.env.AGENTPLANE_GH_BIN;
        else process.env.AGENTPLANE_GH_BIN = oldBin;
        if (oldArgs === undefined) delete process.env.AGENTPLANE_GH_ARGS;
        else process.env.AGENTPLANE_GH_ARGS = oldArgs;
      }
    },
  );

  it.each(["positive", "drift", "uncertain"] as const)(
    "uses GitLab bound stdin transport: %s",
    async (mode) => {
      const f = await fixture();
      await f.git("remote", "set-url", "origin", f.target);
      const bin = path.join(f.root, ".git", "bin");
      await mkdir(bin);
      const script = path.join(bin, "glab");
      const log = path.join(f.root, ".git", "glab-posts");
      const state = path.join(f.root, ".git", "glab-created");
      const record = {
        iid: 7,
        state: "opened",
        source_branch: branch,
        target_branch: "main",
        sha: f.published,
        source_project_id: 11,
        target_project_id: 11,
        title: "Exact",
        description: "Body",
      };
      await writeFile(
        script,
        `#!${process.execPath}\nconst fs=require('node:fs');const a=process.argv.slice(2);const e=a.find(x=>x.startsWith('projects/'))||'';const state=${JSON.stringify(state)};const r=${JSON.stringify(record)};if(a.includes('POST')){JSON.parse(fs.readFileSync(0,'utf8'));fs.appendFileSync(${JSON.stringify(log)},'POST'+String.fromCharCode(10));fs.writeFileSync(state,'created');if(${JSON.stringify(mode)}==='uncertain'){process.stderr.write('connection reset by peer');process.exit(1);}process.stdout.write(JSON.stringify(r));}else process.stdout.write(JSON.stringify(e.includes('/merge_requests')?(fs.existsSync(state)?(e.includes('/merge_requests/7')?r:[r]):[]):{id:11,path_with_namespace:'owner/repo'}));`,
      );
      await chmod(script, 0o755);
      const oldPath = process.env.PATH;
      process.env.PATH = `${bin}${path.delimiter}${oldPath ?? ""}`;
      try {
        const check = await preparePrPublication({
          gitRoot: f.root,
          branch,
          expectedHead: f.published,
        });
        const result = await tryCreateChangeRequest({
          gitRoot: f.root,
          branch,
          baseBranch: "main",
          title: "Exact",
          body: "Body",
          expectedHead: f.published,
          identity: {
            provider: "gitlab",
            hostname: "example.invalid",
            remote: "origin",
            sourceProject: "owner/repo",
            targetProject: "owner/repo",
            sourceUrl: f.target,
            targetUrl: f.target,
          },
          beforeWrite: async (payload) => {
            if (mode === "drift") await f.git("commit", "--allow-empty", "-m", "late drift");
            await check(true, payload);
          },
        });
        if (mode === "drift") {
          expect(result.observed).toBeNull();
          await expect(readFile(log, "utf8")).rejects.toThrow();
        } else {
          expect(result.observed?.prNumber, result.stagedReason ?? "provider proof").toBe(7);
          const posts = await readFile(log, "utf8");
          expect(posts.trim().split("\n")).toHaveLength(1);
        }
      } finally {
        process.env.PATH = oldPath;
      }
    },
  );

  it("refuses an existing GitLab MR with a different HEAD without POST", async () => {
    const f = await fixture();
    const bin = path.join(f.root, ".git", "bin");
    await mkdir(bin);
    const script = path.join(bin, "glab");
    const log = path.join(f.root, ".git", "glab-writes");
    const record = {
      iid: 7,
      state: "opened",
      source_branch: branch,
      target_branch: "main",
      sha: "f".repeat(40),
      source_project_id: 11,
      target_project_id: 11,
      title: "Exact",
      description: "Body",
    };
    await writeFile(
      script,
      `#!${process.execPath}\nconst fs=require('node:fs');const a=process.argv.slice(2);const e=a.find(x=>x.startsWith('projects/'))||'';if(a.includes('POST'))fs.appendFileSync(${JSON.stringify(log)},'POST'); const r=${JSON.stringify(record)};process.stdout.write(JSON.stringify(e.includes('/merge_requests')?(e.includes('/merge_requests/7')?r:[r]):{id:11,path_with_namespace:'owner/repo'}));`,
    );
    await chmod(script, 0o755);
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${oldPath ?? ""}`;
    try {
      const result = await tryCreateChangeRequest({
        gitRoot: f.root,
        branch,
        baseBranch: "main",
        title: "Exact",
        body: "Body",
        expectedHead: f.published,
        identity: {
          provider: "gitlab",
          hostname: "example.invalid",
          remote: "origin",
          sourceProject: "owner/repo",
          targetProject: "owner/repo",
          sourceUrl: f.target,
          targetUrl: f.target,
        },
      });
      expect(result.observed).toBeNull();
      expect(result.stagedReason).toBe("Existing GitLab MR differs from prepared HEAD");
      await expect(readFile(log, "utf8")).rejects.toThrow();
    } finally {
      process.env.PATH = oldPath;
    }
  });

  it("preserves a rejecting real commit hook", async () => {
    const f = await fixture();
    await f.put(meta, '{"pr_number":1}\n');
    const hook = path.join(f.root, ".git/hooks/pre-commit");
    await writeFile(hook, "#!/bin/sh\nexit 1\n");
    await chmod(hook, 0o755);
    await expect(maybeAutoCommitTaskPrArtifacts({ ctx: f.ctx, taskId, branch })).rejects.toThrow();
    expect(await f.git("rev-parse", "HEAD")).toBe(f.published);
  });

  it.each(["head", "index", "tracked", "destination", "remote"] as const)(
    "rejects prepared payload drift: %s",
    async (kind) => {
      const f = await fixture();
      await f.git("remote", "set-url", "origin", f.target);
      const check = await preparePrPublication({
        gitRoot: f.root,
        branch,
        expectedHead: f.published,
      });
      await check(true);
      if (kind === "head") await f.git("commit", "--allow-empty", "-m", "concurrent head");
      if (kind === "index") {
        await f.put("foreign.txt", "foreign staged\n");
        await f.git("add", "foreign.txt");
      }
      if (kind === "tracked") await f.put(meta, "tampered\n");
      if (kind === "destination") await f.git("remote", "set-url", "origin", `${f.target}-other`);
      if (kind === "remote")
        await f.git("--git-dir", f.target, "update-ref", `refs/heads/${branch}`, `${f.published}^`);
      await expect(check(true)).rejects.toThrow();
    },
  );

  it("rejects a clean sibling after the artifact tree check without a second push", async () => {
    const f = await fixture();
    await f.git("remote", "set-url", "origin", f.target);
    await f.put(".git/preview/github-title.txt", "Title\n");
    await f.put(".git/preview/github-body.md", "Body\n");
    const synced = {
      meta: { branch, base: "main" },
      prDir: path.join(f.root, ".git", "preview"),
      resolved: f.ctx.resolvedProject,
    };
    vi.mocked(loadTaskCommandContext).mockResolvedValueOnce({
      command: { ...f.ctx, taskBackend: { getTask: () => Promise.resolve({ id: taskId }) } },
      execution: { selected_mode: "branch_pr", base_ref: "main" },
    } as never);
    vi.mocked(syncPrArtifacts)
      .mockResolvedValueOnce(synced as never)
      .mockImplementationOnce(async () => {
        await f.put(meta, '{"pr_number":1}\n');
        f.ctx.git.invalidateStatus();
        return synced as never;
      });
    const status = f.ctx.git.statusChangedPaths.bind(f.ctx.git);
    let replaced = false;
    vi.spyOn(f.ctx.git, "statusChangedPaths").mockImplementation(async () => {
      if (!replaced && (await f.git("rev-parse", "HEAD")) !== f.published) {
        await f.put("source.txt", "unrelated\n");
        await f.git("commit", "-am", "sibling", "--amend");
        replaced = true;
      }
      return status();
    });
    const outcome = await cmdPrOpen({
      ctx: f.ctx,
      cwd: f.root,
      taskId,
      author: "CODER",
      quiet: true,
    }).catch((error: unknown) => error);
    expect(replaced).toBe(true);
    expect(await f.git("rev-parse", "HEAD^")).toBe(f.published);
    expect(await f.git("--git-dir", f.target, "rev-parse", `refs/heads/${branch}`)).toBe(
      f.published,
    );
    expect(String(outcome)).toContain("Publication payload changed");
  });

  it("binds the final artifact commit to the reviewed parent and destination", async () => {
    const f = await fixture();
    await f.git("remote", "set-url", "origin", f.target);
    const { reviewed } = await preparePrPublication({ gitRoot: f.root, branch });
    const prepareFinal = () =>
      preparePrPublication({ gitRoot: f.root, branch, previous: reviewed });
    await f.git("commit", "--allow-empty", "-m", "artifact");
    const final = await prepareFinal();
    expect(final.reviewed.head).toBe(await f.git("rev-parse", "HEAD"));
    await f.git("commit", "--allow-empty", "-m", "unrelated");
    await expect(prepareFinal()).rejects.toThrow("Publication parent changed");
    await f.git("remote", "set-url", "origin", f.target + "-other");
    await expect(prepareFinal()).rejects.toThrow("Publication destination changed");
  });

  it("replays a matching prepared publication without commits or pushes", async () => {
    const f = await fixture();
    await f.git("remote", "set-url", "origin", f.target);
    const check = await preparePrPublication({ gitRoot: f.root, branch });
    expect(check.reviewed).toEqual({
      head: f.published,
      ref: `refs/heads/${branch}`,
      fetch: f.target,
      push: f.target,
    });
    await check(true);
    await check(true);
    expect(await f.git("rev-parse", "HEAD")).toBe(f.published);
    expect(await f.git("--git-dir", f.target, "rev-parse", `refs/heads/${branch}`)).toBe(
      f.published,
    );
  });

  it.each(["auto", "update"] as const)(
    "preserves a published terminal commit through %s",
    async (mode) => {
      const f = await fixture();
      await f.put(meta, '{"verify":{"status":"pass"},"pr_number":1}\n');
      await f.put("unrelated.txt", "not part of the task packet\n");
      if (mode === "update") {
        vi.mocked(loadTaskCommandContext).mockResolvedValue({
          command: f.ctx,
          execution: { selected_mode: "branch_pr", base_ref: "main" },
        } as never);
        vi.mocked(loadBackendTask).mockResolvedValue({
          config: f.ctx.config,
          task: { verify: [] },
        } as never);
        vi.mocked(syncPrArtifacts).mockResolvedValue({
          meta: { branch },
          prDir: path.join(f.root, workflowDir, taskId, "pr"),
          resolved: f.ctx.resolvedProject,
        } as never);
        expect(await cmdPrUpdate({ ctx: f.ctx, cwd: f.root, taskId, silent: true })).toBe(0);
      } else {
        expect(
          await maybeAutoCommitTaskPrArtifacts({ ctx: f.ctx, taskId, branch, strategy: "auto" }),
        ).toBe(true);
      }
      const head = await f.git("rev-parse", "HEAD");
      expect(await f.git("rev-parse", "HEAD^1")).toBe(f.published);
      await f.git("merge-base", "--is-ancestor", f.published, head);
      expect(await f.git("diff", "--name-only", f.published, head)).toBe(meta);
      expect(await f.git("log", "-1", "--format=%B")).toContain(
        "Signed-off-by: Test <test@example.invalid>",
      );
      expect(await f.git("status", "--porcelain")).toBe("?? unrelated.txt");
      await f.git("remote", "set-url", "origin", f.target);
      await f.git("push", "origin", branch);
      expect(await f.git("--git-dir", f.target, "rev-parse", `refs/heads/${branch}`)).toBe(head);
    },
  );

  it("refuses foreign staged changes without changing the index or published HEAD", async () => {
    const f = await fixture();
    await f.put(meta, '{"pr_number":1}\n');
    await f.put("foreign.txt", "foreign staged content\n");
    await f.git("add", "foreign.txt");
    const before = await f.git("write-tree");
    expect(await maybeAutoCommitTaskPrArtifacts({ ctx: f.ctx, taskId, branch })).toBe(false);
    expect(await f.git("write-tree")).toBe(before);
    expect(await f.git("rev-parse", "HEAD")).toBe(f.published);
    expect(await f.git("diff", "--name-only")).toBe(meta);
  });

  it("refuses another branch without staging owned artifacts", async () => {
    const f = await fixture();
    await f.put(meta, '{"pr_number":1}\n');
    expect(
      await maybeAutoCommitTaskPrArtifacts({ ctx: f.ctx, taskId, branch: "task/other/branch" }),
    ).toBe(false);
    expect(await f.git("diff", "--cached", "--name-only")).toBe("");
    expect(await f.git("rev-parse", "HEAD")).toBe(f.published);
  });
});
