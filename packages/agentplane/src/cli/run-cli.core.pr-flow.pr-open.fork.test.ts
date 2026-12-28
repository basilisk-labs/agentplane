import { resolvePrHeadPublicationStatus } from "../commands/pr/head-publication.js";
import { describe } from "vitest";
import {
  PR_FLOW_INTEGRATION_TIMEOUT_MS,
  captureStdIO,
  chmod,
  cleanGitEnv,
  configureGitUser,
  defaultConfig,
  execFile,
  expect,
  it,
  mkGitRepoRootWithBranch,
  mkTempDir,
  path,
  promisify,
  readFile,
  runCli,
  runCliSilent,
  writeConfig,
  writeFile,
} from "@agentplane/testkit/cli-core-pr-flow";
import { pushTaskBranchUpstreamIfConfigured } from "../commands/pr/branch-publication.js";
import { preparePrPublication } from "../commands/pr/internal/auto-commit.js";
import {
  resolveGitHostIdentity,
  toRecordedGitHostIdentity,
} from "../commands/pr/internal/git-host-identity.js";

async function fork(host = "github.com", fault?: "create" | "readback") {
  const root = await mkGitRepoRootWithBranch("main");
  const config = defaultConfig();
  config.workflow_mode = "branch_pr";
  await writeConfig(root, config);
  await configureGitUser(root);
  const exec = promisify(execFile);
  const git = async (...args: string[]) => {
    const { stdout } = await exec("git", args, { cwd: root, env: cleanGitEnv() });
    return stdout.trim();
  };
  const source = await mkTempDir(),
    target = await mkTempDir(),
    bin = await mkTempDir();
  const fetchUrl = `https://${host}/upstream/repo.git`,
    pushUrl = `https://${host}/author/repo.git`;
  await git("init", "--bare", source);
  await git("init", "--bare", target);
  await git("add", ".");
  await git("commit", "--allow-empty", "-m", "base");
  const base = await git("rev-parse", "HEAD");
  await git("remote", "add", "origin", fetchUrl);
  await git("remote", "set-url", "--push", "origin", pushUrl);
  await git("push", target, "HEAD:refs/heads/main");
  await runCliSilent(["branch", "base", "set", "main", "--root", root]);
  const io = captureStdIO();
  try {
    expect(
      await runCli([
        "task",
        "new",
        "--title",
        "Publish fork",
        "--description",
        "Verify fork direction",
        "--owner",
        "CODER",
        "--tag",
        "github",
        "--root",
        root,
      ]),
      io.stderr,
    ).toBe(0);
  } finally {
    io.restore();
  }
  const id = io.stdout.trim();
  const branch = `task/${id}/fork`;
  const ref = `refs/heads/${branch}`;
  await git("checkout", "-b", branch);
  await git("add", ".");
  await git("commit", "--allow-empty", "-m", "task");
  await git("push", target, `${base}:${ref}`);
  const tracking = `refs/remotes/origin/${branch}`;
  await git("update-ref", tracking, base);
  const previous = process.env.PATH;
  const { stdout } = await exec("which", ["git"]);
  const real = stdout.trim();
  const pushes = path.join(bin, "pushes");
  const posts = path.join(bin, "posts");
  await writeFile(pushes, "");
  await writeFile(posts, "");
  const launcher = path.join(bin, "git");
  await writeFile(
    launcher,
    `#!/bin/sh
verb=$1
if [ "$1" = -c ]; then verb=$3; fi
case "$verb" in
 push) echo "$@" >> "${pushes}" ;;
 fetch|ls-remote) ;;
 *) exec "${real}" "$@" ;;
esac
"${real}" -c "url.${source}.insteadOf=${pushUrl}" -c "url.${target}.insteadOf=${fetchUrl}" -c "url.${target}.insteadOf=git@github.com:upstream/repo.git" "$@" || exit 1
if [ "$verb" = push ] && [ -f "${bin}/uncertain" ]; then exit 1; fi
`,
  );
  await chmod(launcher, 0o755);
  const provider = path.join(bin, host === "github.com" ? "gh" : "glab");
  await writeFile(
    provider,
    `#!/usr/bin/env node
const fs=require('node:fs'),args=process.argv.slice(2);
const endpoint=args.find(a=>a.startsWith('repos/')||a.startsWith('projects/'))||'';
const posts=${JSON.stringify(posts)};
const post=args.includes('POST');
if (post) fs.appendFileSync(posts,JSON.stringify({endpoint,...JSON.parse(fs.readFileSync(0,'utf8'))})+'\\n');
const data=fs.readFileSync(posts,'utf8').trim();
const send=value=>{console.log(JSON.stringify(value));process.exit(0)};
if (endpoint==='projects/author%2Frepo') send({id:7});
if (endpoint==='projects/upstream%2Frepo') send({id:9});
if (!data || endpoint.includes('?')) send([]);
const payload=JSON.parse(data);
const sha=require('node:child_process').execFileSync(${JSON.stringify(real)},['--git-dir',${JSON.stringify(source)},'rev-parse',${JSON.stringify(ref)}],{encoding:'utf8'}).trim();
const branch=${JSON.stringify(branch)};
if(endpoint.startsWith('repos/upstream/repo/pulls')) {
  const fault=${JSON.stringify(fault ?? null)};
  const repo=post && fault==='create' ? null : {full_name:!post && fault==='readback' ? 'author/other' : 'author/repo'};
  send({...payload,number:42,state:'open',html_url:'https://github.com/upstream/repo/pull/42',head:{ref:branch,sha,repo},base:{ref:'main',repo:{full_name:'upstream/repo'}}});
}
if(endpoint.includes('/merge_requests')) send({...payload,iid:42,state:'opened',web_url:'https://gitlab.com/upstream/repo/-/merge_requests/42',source_project_id:7,sha,has_conflicts:false,detailed_merge_status:'mergeable'});
send([]);
`,
  );
  await chmod(provider, 0o755);
  process.env.PATH = `${bin}${path.delimiter}${previous}`;
  return {
    git,
    root,
    branch,
    id,
    ref,
    base,
    tracking,
    source,
    target,
    bin,
    posts,
    pushes,
    pushUrl,
    restore: () => {
      process.env.PATH = previous;
    },
  };
}

function openArgs(f: Awaited<ReturnType<typeof fork>>) {
  return ["pr", "open", f.id, "--author", "CODER", "--branch", f.branch, "--root", f.root];
}

describe("hosted fork publication", { timeout: PR_FLOW_INTEGRATION_TIMEOUT_MS }, () => {
  it.each(["github.com", "gitlab.com"])("opens on %s using the fork head", async (host) => {
    const f = await fork(host);
    try {
      if (host === "gitlab.com") await f.git("push", f.source, `${f.base}:${f.ref}`);
      const io = captureStdIO();
      try {
        const code = await runCli(openArgs(f));
        expect(code, io.stderr).toBe(0);
        expect(io.stdout).toContain("42");
      } finally {
        io.restore();
      }
      const request = JSON.parse(await readFile(f.posts, "utf8")) as unknown;
      expect(request).toMatchObject(
        host === "github.com"
          ? { endpoint: "repos/upstream/repo/pulls", head: `author:${f.branch}`, base: "main" }
          : {
              endpoint: "projects/author%2Frepo/merge_requests",
              source_branch: f.branch,
              target_branch: "main",
              target_project_id: 9,
            },
      );
      expect(await f.git("--git-dir", f.source, "rev-parse", f.ref)).toBe(
        await f.git("rev-parse", "HEAD"),
      );
      expect(await f.git("--git-dir", f.target, "rev-parse", f.ref)).toBe(f.base);
      expect(await f.git("rev-parse", f.tracking)).toBe(f.base);
      expect(await readFile(f.pushes, "utf8")).not.toContain("--force");
    } finally {
      f.restore();
    }
  });
  it("keeps a GitHub POST without source proof uncertain across retry", async () => {
    const f = await fork("github.com", "create");
    const io = captureStdIO();
    try {
      const metaPath = path.join(f.root, ".agentplane", "tasks", f.id, "pr", "meta.json");
      expect(await runCli(openArgs(f)), io.stderr).toBe(0);
      const raw = await readFile(metaPath, "utf8");
      const meta = JSON.parse(raw) as { pr_number?: number; artifact_state_reason?: string };
      expect(meta).toMatchObject({ artifact_state: "remote_failed" });
      expect(meta.artifact_state_reason).toContain("create outcome uncertain");
      expect(meta.pr_number).toBeUndefined();
      const pushes = await readFile(f.pushes, "utf8");
      expect(await runCli(openArgs(f))).not.toBe(0);
      expect(io.stderr).toContain("exact payload reconciliation is required");
      expect(await readFile(metaPath, "utf8")).toBe(raw);
      expect(await readFile(f.pushes, "utf8")).toBe(pushes);
      const posts = await readFile(f.posts, "utf8");
      expect(posts.trim().split("\n")).toHaveLength(1);
    } finally {
      io.restore();
      f.restore();
    }
  });
  it("rejects final GitHub readback from another fork even at the published SHA", async () => {
    const f = await fork("github.com", "readback");
    const io = captureStdIO();
    try {
      expect(await runCli(openArgs(f)), io.stderr).not.toBe(0);
      expect(io.stderr).toContain("does not confirm the final local and upstream head");
      expect(await f.git("--git-dir", f.source, "rev-parse", f.ref)).toBe(
        await f.git("rev-parse", "HEAD"),
      );
      const posts = await readFile(f.posts, "utf8");
      expect(posts.trim().split("\n")).toHaveLength(1);
    } finally {
      io.restore();
      f.restore();
    }
  });
  it("reads back an uncertain write and leaves an equal source alone", async () => {
    const f = await fork();
    try {
      const opts = { gitRoot: f.root, branch: f.branch };
      const provider = toRecordedGitHostIdentity(await resolveGitHostIdentity(opts));
      const { reviewed } = await preparePrPublication({ ...opts, provider });
      await writeFile(path.join(f.bin, "uncertain"), "");
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(await pushTaskBranchUpstreamIfConfigured({ ...opts, reviewed })).toBe(true);
      }
      expect(await f.git("--git-dir", f.source, "rev-parse", f.ref)).toBe(reviewed.head);
      const log = await readFile(f.pushes, "utf8");
      expect(log.trim().split("\n")).toHaveLength(1);
      expect(await f.git("rev-parse", f.tracking)).toBe(f.base);
    } finally {
      f.restore();
    }
  });
  it("rejects a divergent fork without force or retry", async () => {
    const f = await fork();
    try {
      const opts = { gitRoot: f.root, branch: f.branch };
      const other = await f.git("commit-tree", "HEAD^{tree}", "-p", f.base, "-m", "other");
      await f.git("push", f.source, `${other}:${f.ref}`);
      await writeFile(f.pushes, "");
      const provider = toRecordedGitHostIdentity(await resolveGitHostIdentity(opts));
      const { reviewed } = await preparePrPublication({ ...opts, provider });
      await expect(pushTaskBranchUpstreamIfConfigured({ ...opts, reviewed })).rejects.toThrow();
      expect(await f.git("--git-dir", f.source, "rev-parse", f.ref)).toBe(other);
      const log = await readFile(f.pushes, "utf8");
      const pushes = log.trim();
      expect(pushes.split("\n")).toHaveLength(1);
      expect(pushes).toContain(`${reviewed.head}:${f.ref}`);
      expect(pushes).not.toContain("--force");
    } finally {
      f.restore();
    }
  });
  it("requires a complete matching provider binding before publishing", async () => {
    const f = await fork();
    try {
      const opts = { gitRoot: f.root, branch: f.branch };
      const provider = toRecordedGitHostIdentity(await resolveGitHostIdentity(opts));
      const prepared = await preparePrPublication({ ...opts, provider });
      await expect(pushTaskBranchUpstreamIfConfigured(opts)).rejects.toThrow("repositories differ");
      for (const changed of [
        undefined,
        { ...provider, hostname: null },
        { ...provider, kind: "gitlab" },
        { ...provider, remote: "another" },
        {
          ...provider,
          source_project: provider.target_project,
          target_project: provider.source_project,
        },
      ]) {
        const reviewed = { ...prepared.reviewed, provider: changed };
        await expect(pushTaskBranchUpstreamIfConfigured({ ...opts, reviewed })).rejects.toThrow();
      }
      expect(await readFile(f.pushes, "utf8")).toBe("");
    } finally {
      f.restore();
    }
  });
  it.each(["cross-host", "push", "fetch", "ambiguous", "head", "remote"])(
    "rejects %s drift before push",
    async (change) => {
      const f = await fork();
      try {
        const opts = { gitRoot: f.root, branch: f.branch };
        const provider = toRecordedGitHostIdentity(await resolveGitHostIdentity(opts));
        const { reviewed } = await preparePrPublication({ ...opts, provider });
        switch (change) {
          case "head": {
            await f.git("commit", "--allow-empty", "-m", "drift");
            break;
          }
          case "remote": {
            await f.git("config", `branch.${f.branch}.remote`, "another");
            break;
          }
          case "cross-host": {
            await f.git(
              "remote",
              "set-url",
              "--push",
              "origin",
              "https://gitlab.com/author/repo.git",
            );
            break;
          }
          case "push": {
            await f.git("remote", "set-url", "--push", "origin", "git@github.com:author/repo.git");
            break;
          }
          case "fetch": {
            await f.git("remote", "set-url", "origin", "git@github.com:upstream/repo.git");
            break;
          }
          case "ambiguous": {
            await f.git("remote", "set-url", "--add", "--push", "origin", f.pushUrl);
            break;
          }
        }
        await expect(pushTaskBranchUpstreamIfConfigured({ ...opts, reviewed })).rejects.toThrow();
        expect(await readFile(f.pushes, "utf8")).toBe("");
        expect(await f.git("--git-dir", f.target, "rev-parse", f.ref)).toBe(f.base);
      } finally {
        f.restore();
      }
    },
  );
  it("keeps split transports for the same project", async () => {
    const f = await fork();
    try {
      await f.git("remote", "set-url", "--push", "origin", "git@github.com:upstream/repo.git");
      expect(await pushTaskBranchUpstreamIfConfigured({ gitRoot: f.root, branch: f.branch })).toBe(
        true,
      );
      expect(await f.git("--git-dir", f.target, "rev-parse", f.ref)).toBe(
        await f.git("rev-parse", "HEAD"),
      );
    } finally {
      f.restore();
    }
  });
  it("does not accept matching tracking and provider heads when the fork ref is absent", async () => {
    const f = await fork();
    try {
      const opts = { gitRoot: f.root, branch: f.branch };
      await f.git("branch", "--set-upstream-to", `origin/${f.branch}`);
      const localHeadSha = await f.git("rev-parse", "HEAD");
      await f.git("update-ref", f.tracking, localHeadSha);
      const identity = await resolveGitHostIdentity(opts);
      expect(
        await resolvePrHeadPublicationStatus({
          ...opts,
          localHeadSha,
          providerObservation: { state: "found", headSha: localHeadSha, identity },
        }),
      ).toMatchObject({ state: "unpublished", upstreamHeadSha: null });
    } finally {
      f.restore();
    }
  });
});
