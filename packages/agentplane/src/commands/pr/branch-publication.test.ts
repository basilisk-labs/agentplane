import { describe, expect, it } from "vitest";

import {
  chmod,
  cleanGitEnv,
  configureGitUser,
  configurePushableOrigin,
  execFile,
  installFakeGhPrApi,
  mkdir,
  mkGitRepoRootWithBranch,
  mkdtemp,
  os,
  path,
  promisify,
  readFile,
  writeFile,
} from "@agentplane/testkit/cli-core-pr-flow";

import { pushTaskBranchUpstreamIfConfigured } from "./branch-publication.js";

const TEST_TIMEOUT_MS = 180_000;
const MATCHING_GITHUB_PUSH_URL = "git@github.com:example/repo.git";

async function readRemoteHead(root: string, remotePath: string, branch: string): Promise<string> {
  const execFileAsync = promisify(execFile);
  const { stdout } = await execFileAsync(
    "git",
    ["ls-remote", "--heads", remotePath, `refs/heads/${branch}`],
    {
      cwd: root,
      env: cleanGitEnv(),
    },
  );
  return stdout.trim().split(/\s+/, 1)[0] ?? "";
}

async function installGithubPushTransport(opts: {
  root: string;
  remotePath: string;
  branch: string;
  advertisedPushUrl?: string;
  advertisedRemoteHead?: string | null;
  raceHead?: string | null;
  sourceRaceHead?: string | null;
  uncertainSuccess?: boolean;
  ambiguousObservation?: boolean;
}): Promise<{ fakeGitBin: string; pushLogPath: string }> {
  const execFileAsync = promisify(execFile);
  const fakeGitBin = await mkdtemp(path.join(os.tmpdir(), "agentplane-github-push-transport-"));
  const { stdout: realGitStdout } = await execFileAsync("which", ["git"], {
    cwd: opts.root,
    env: cleanGitEnv(),
  });
  const advertisedPushUrl = opts.advertisedPushUrl ?? MATCHING_GITHUB_PUSH_URL;
  const pushLogPath = path.join(fakeGitBin, "push.log");
  await writeFile(pushLogPath, "", "utf8");
  const fakeGitPath = path.join(fakeGitBin, "git");
  await writeFile(
    fakeGitPath,
    [
      "#!/usr/bin/env node",
      "const fs = require('node:fs');",
      "const { spawnSync } = require('node:child_process');",
      `const realGit = ${JSON.stringify(realGitStdout.trim())};`,
      `const remotePath = ${JSON.stringify(opts.remotePath)};`,
      `const remoteRef = ${JSON.stringify(`refs/heads/${opts.branch}`)};`,
      `const advertisedFetchUrl = ${JSON.stringify(MATCHING_GITHUB_PUSH_URL)};`,
      `const advertisedPushUrl = ${JSON.stringify(advertisedPushUrl)};`,
      `const advertisedRemoteHead = ${JSON.stringify(opts.advertisedRemoteHead ?? null)};`,
      `const raceHead = ${JSON.stringify(opts.raceHead ?? null)};`,
      `const sourceRaceHead = ${JSON.stringify(opts.sourceRaceHead ?? null)};`,
      `const pushLogPath = ${JSON.stringify(pushLogPath)};`,
      "const args = process.argv.slice(2);",
      `const uncertainSuccess = ${JSON.stringify(opts.uncertainSuccess ?? false)};`,
      `const ambiguousObservation = ${JSON.stringify(opts.ambiguousObservation ?? false)};`,
      "if (args[0] === 'remote' && args[1] === 'get-url' && args.at(-1) === 'origin') {",
      "  if (args.includes('--push')) {",
      "    console.log(advertisedPushUrl);",
      "    process.exit(0);",
      "  }",
      "  if (args.includes('--all')) {",
      "    console.log(advertisedFetchUrl);",
      "    process.exit(0);",
      "  }",
      "}",
      "if (ambiguousObservation && args[0] === 'ls-remote') { console.log('a'.repeat(40) + '\\t' + remoteRef + '\\n' + 'b'.repeat(40) + '\\t' + remoteRef); process.exit(0); }",
      "if (advertisedRemoteHead && args[0] === 'ls-remote' && args.includes(remoteRef)) {",
      "  console.log(`${advertisedRemoteHead}\\t${remoteRef}`);",
      "  process.exit(0);",
      "}",
      "if (args[0] === 'push') fs.appendFileSync(pushLogPath, `${JSON.stringify(args)}\\n`);",
      "if (raceHead && args[0] === 'push' && args.some((arg) => arg.includes(':refs/heads/'))) {",
      "  const update = spawnSync(realGit, [`--git-dir=${remotePath}`, 'update-ref', remoteRef, raceHead], { stdio: 'inherit', env: process.env });",
      "  if (update.error) throw update.error;",
      "  if ((update.status ?? 1) !== 0) process.exit(update.status ?? 1);",
      "}",
      "if (sourceRaceHead && args[0] === 'push' && args.some((arg) => arg.includes(':refs/heads/'))) {",
      "  const update = spawnSync(realGit, ['update-ref', 'HEAD', sourceRaceHead], { cwd: process.cwd(), stdio: 'inherit', env: process.env });",
      "  if (update.error) throw update.error;",
      "  if ((update.status ?? 1) !== 0) process.exit(update.status ?? 1);",
      "}",
      "const forwarded = args.map((arg) => arg === advertisedPushUrl ? remotePath : arg);",
      "const result = spawnSync(realGit, forwarded, { stdio: 'inherit', env: process.env });",
      "if (result.error) throw result.error;",
      "process.exit(uncertainSuccess && args[0] === 'push' && result.status === 0 ? 1 : (result.status ?? 1));",
      "",
    ].join("\n"),
    "utf8",
  );
  await chmod(fakeGitPath, 0o755);
  return { fakeGitBin, pushLogPath };
}

async function setupRewrittenOpenPrBranch(
  scenarioName: string,
  options: { changedPath?: string } = {},
): Promise<{
  branch: string;
  fakeGhBin: string;
  fakeGitBin: string;
  localHead: string;
  oldHead: string;
  pushLogPath: string;
  remotePath: string;
  root: string;
}> {
  const root = await mkGitRepoRootWithBranch("main");
  await configureGitUser(root);
  const execFileAsync = promisify(execFile);
  await execFileAsync("git", ["remote", "add", "origin", "https://github.com/example/repo.git"], {
    cwd: root,
    env: cleanGitEnv(),
  });
  const remotePath = await configurePushableOrigin(root);
  await execFileAsync("git", ["commit", "--allow-empty", "-m", "chore initial main"], {
    cwd: root,
    env: cleanGitEnv(),
  });

  const branch = `task/T-LEASE/${scenarioName}`;
  await execFileAsync("git", ["checkout", "-b", branch], {
    cwd: root,
    env: cleanGitEnv(),
  });
  if (options.changedPath) {
    await mkdir(path.dirname(path.join(root, options.changedPath)), { recursive: true });
    await writeFile(path.join(root, options.changedPath), "remote task evidence\n", "utf8");
    await execFileAsync("git", ["add", "--", options.changedPath], {
      cwd: root,
      env: cleanGitEnv(),
    });
  }
  await execFileAsync("git", ["commit", "--allow-empty", "-m", "feat original task head"], {
    cwd: root,
    env: cleanGitEnv(),
  });
  const { stdout: oldHeadStdout } = await execFileAsync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    env: cleanGitEnv(),
  });
  const oldHead = oldHeadStdout.trim();
  await execFileAsync("git", ["push", "-u", "origin", `HEAD:refs/heads/${branch}`], {
    cwd: root,
    env: cleanGitEnv(),
  });
  await execFileAsync(
    "git",
    ["fetch", remotePath, `+refs/heads/${branch}:refs/remotes/origin/${branch}`],
    { cwd: root, env: cleanGitEnv() },
  );
  if (options.changedPath) {
    await writeFile(path.join(root, options.changedPath), "local task evidence\n", "utf8");
    await execFileAsync("git", ["add", "--", options.changedPath], {
      cwd: root,
      env: cleanGitEnv(),
    });
  }
  await execFileAsync(
    "git",
    ["config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main"],
    { cwd: root, env: cleanGitEnv() },
  );
  await execFileAsync(
    "git",
    ["commit", "--amend", "--allow-empty", "-m", "feat rebased task head"],
    {
      cwd: root,
      env: cleanGitEnv(),
    },
  );
  const { stdout: localHeadStdout } = await execFileAsync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    env: cleanGitEnv(),
  });
  const localHead = localHeadStdout.trim();
  expect(localHead).not.toBe(oldHead);

  const { fakeBin: fakeGhBin } = await installFakeGhPrApi({
    scenarioName,
    branch,
    existingResponse: [
      {
        number: 321,
        html_url: "https://github.com/example/repo/pull/321",
        state: "open",
        merged_at: null,
        merge_commit_sha: null,
        head: { ref: branch, sha: oldHead },
        base: { ref: "main" },
      },
    ],
    createResponse: {},
  });
  const { fakeGitBin, pushLogPath } = await installGithubPushTransport({
    root,
    remotePath,
    branch,
  });
  return {
    branch,
    fakeGhBin,
    fakeGitBin,
    localHead,
    oldHead,
    pushLogPath,
    remotePath,
    root,
  };
}

async function setupConstrainedRefspecBranch(): Promise<{
  branch: string;
  root: string;
}> {
  const root = await mkGitRepoRootWithBranch("main");
  const execFileAsync = promisify(execFile);
  await configureGitUser(root);
  const remotePath = await mkdtemp(path.join(os.tmpdir(), "agentplane-pr-publication-origin-"));
  await execFileAsync("git", ["init", "--bare", remotePath], {
    cwd: root,
    env: cleanGitEnv(),
  });
  await execFileAsync("git", ["remote", "add", "origin", remotePath], {
    cwd: root,
    env: cleanGitEnv(),
  });
  await execFileAsync(
    "git",
    ["config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main"],
    { cwd: root, env: cleanGitEnv() },
  );
  await execFileAsync("git", ["commit", "--allow-empty", "-m", "chore initial main"], {
    cwd: root,
    env: cleanGitEnv(),
  });

  const branch = "task/T-TRACK/constrained-refspec";
  await execFileAsync("git", ["checkout", "-b", branch], {
    cwd: root,
    env: cleanGitEnv(),
  });
  await execFileAsync("git", ["commit", "--allow-empty", "-m", "feat task head"], {
    cwd: root,
    env: cleanGitEnv(),
  });
  return { branch, root };
}

const openPr = { prNumber: 321 };
const orphanTask = {
  taskId: "T-LEASE",
  workflowDir: ".agentplane/tasks",
  tasksPath: ".agentplane/tasks.json",
};

async function expectRejectedPublication(
  fixture: Awaited<ReturnType<typeof setupRewrittenOpenPrBranch>>,
  target: typeof openPr | typeof orphanTask,
  expectedHead = fixture.oldHead,
): Promise<void> {
  const originalPath = process.env.PATH;
  process.env.PATH = `${fixture.fakeGitBin}${path.delimiter}${fixture.fakeGhBin}${path.delimiter}${originalPath ?? ""}`;
  try {
    await expect(
      pushTaskBranchUpstreamIfConfigured({
        gitRoot: fixture.root,
        branch: fixture.branch,
        baseBranch: "main",
        ...target,
      }),
    ).rejects.toThrow();
  } finally {
    process.env.PATH = originalPath;
  }
  await expect(readRemoteHead(fixture.root, fixture.remotePath, fixture.branch)).resolves.toBe(
    expectedHead,
  );
}

describe("PR task branch publication", { timeout: TEST_TIMEOUT_MS }, () => {
  it("does not publish annotated tags enabled by push.followTags", async () => {
    const fixture = await setupConstrainedRefspecBranch();
    const git = (args: string[]) =>
      promisify(execFile)("git", args, { cwd: fixture.root, env: cleanGitEnv() });
    await git(["tag", "-a", "private-tag", "-m", "local only"]);
    await git(["config", "push.followTags", "true"]);
    await expect(
      pushTaskBranchUpstreamIfConfigured({ gitRoot: fixture.root, branch: fixture.branch }),
    ).resolves.toBe(true);
    const remote = await git(["remote", "get-url", "origin"]).then((result) =>
      result.stdout.trim(),
    );
    expect(await git(["ls-remote", "--tags", remote]).then((result) => result.stdout.trim())).toBe(
      "",
    );
  });

  it.each([
    ["remote.origin.mirror", "true"],
    ["push.pushOption", "unexpected-effect"],
    ["url./unused/.insteadOf", "unused:"],
    ["url./unused/.pushInsteadOf", "unused:"],
  ])("rejects unsafe configuration %s before publication", async (key, value) => {
    const fixture = await setupConstrainedRefspecBranch();
    const git = (args: string[]) =>
      promisify(execFile)("git", args, { cwd: fixture.root, env: cleanGitEnv() });
    const remote = await git(["remote", "get-url", "origin"]).then((result) =>
      result.stdout.trim(),
    );
    await git(["config", key, value]);
    await expect(
      pushTaskBranchUpstreamIfConfigured({ gitRoot: fixture.root, branch: fixture.branch }),
    ).rejects.toThrow("Unsafe publication configuration");
    expect(await readRemoteHead(fixture.root, remote, fixture.branch)).toBe("");
  });

  it("does not recursively publish a submodule with configured on-demand pushes", async () => {
    const fixture = await setupConstrainedRefspecBranch();
    const git = (args: string[], cwd = fixture.root) =>
      promisify(execFile)("git", args, { cwd, env: cleanGitEnv() });
    const sub = await setupConstrainedRefspecBranch();
    const remote = await git(["remote", "get-url", "origin"], sub.root).then((result) =>
      result.stdout.trim(),
    );
    await git(["push", "origin", `HEAD:refs/heads/${sub.branch}`], sub.root);
    await git([
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      "-b",
      sub.branch,
      remote,
      "sub",
    ]);
    const checkout = path.join(fixture.root, "sub");
    await configureGitUser(checkout);
    await git(["commit", "--allow-empty", "-m", "unpublished submodule"], checkout);
    const unpublished = await git(["rev-parse", "HEAD"], checkout).then((result) =>
      result.stdout.trim(),
    );
    await git(["add", "."]);
    await git(["commit", "-m", "reference unpublished submodule"]);
    await git(["config", "push.recurseSubmodules", "on-demand"]);
    await expect(
      pushTaskBranchUpstreamIfConfigured({ gitRoot: fixture.root, branch: fixture.branch }),
    ).resolves.toBe(true);
    expect(await readRemoteHead(fixture.root, remote, sub.branch)).not.toBe(unpublished);
  });

  it("never redirects a target with trailing whitespace to a different bare repository", async () => {
    const fixture = await setupConstrainedRefspecBranch();
    const git = (args: string[]) =>
      promisify(execFile)("git", args, { cwd: fixture.root, env: cleanGitEnv() });
    const parent = await mkdtemp(path.join(os.tmpdir(), "publication-identity-"));
    const wrong = path.join(parent, "remote.git");
    const intended = `${wrong} `;
    await git(["init", "--bare", wrong]);
    await git(["init", "--bare", intended]);
    await git(["remote", "set-url", "origin", intended]);
    await expect(
      pushTaskBranchUpstreamIfConfigured({ gitRoot: fixture.root, branch: fixture.branch }),
    ).rejects.toThrow("Ambiguous publication repository");
    expect(await readRemoteHead(fixture.root, wrong, fixture.branch)).toBe("");
    expect(await readRemoteHead(fixture.root, intended, fixture.branch)).toBe("");
  });

  it("does not interpret newlines in unrelated config values as publication settings", async () => {
    const fixture = await setupConstrainedRefspecBranch();
    await promisify(execFile)("git", ["config", "test.note", "note\npush.pushoption=forged"], {
      cwd: fixture.root,
      env: cleanGitEnv(),
    });
    await expect(
      pushTaskBranchUpstreamIfConfigured({ gitRoot: fixture.root, branch: fixture.branch }),
    ).resolves.toBe(true);
  });

  it("rejects multiline target output before publication", async () => {
    const fixture = await setupConstrainedRefspecBranch();
    await promisify(execFile)("git", ["remote", "set-url", "origin", "local\nambiguous"], {
      cwd: fixture.root,
      env: cleanGitEnv(),
    });
    await expect(
      pushTaskBranchUpstreamIfConfigured({ gitRoot: fixture.root, branch: fixture.branch }),
    ).rejects.toThrow("Ambiguous publication repository");
  });

  it("returns false for a local-only branch without a configured remote", async () => {
    const fixture = await setupConstrainedRefspecBranch();
    await promisify(execFile)("git", ["remote", "remove", "origin"], {
      cwd: fixture.root,
      env: cleanGitEnv(),
    });
    await expect(
      pushTaskBranchUpstreamIfConfigured({ gitRoot: fixture.root, branch: fixture.branch }),
    ).resolves.toBe(false);
  });

  it("pins the source on an otherwise publishable branch and rejects a concurrent local change", async () => {
    const fixture = await setupConstrainedRefspecBranch();
    const run = promisify(execFile);
    const git = (args: string[]) => run("git", args, { cwd: fixture.root, env: cleanGitEnv() });
    const { stdout: pinned } = await git(["rev-parse", "HEAD"]);
    await git(["commit", "--allow-empty", "-m", "concurrent source"]);
    const { stdout: changed } = await git(["rev-parse", "HEAD"]);
    await git(["update-ref", `refs/heads/${fixture.branch}`, pinned.trim()]);
    const { stdout: remote } = await git(["remote", "get-url", "origin"]);
    const transport = await installGithubPushTransport({
      root: fixture.root,
      remotePath: remote.trim(),
      branch: fixture.branch,
      sourceRaceHead: changed.trim(),
    });
    const originalPath = process.env.PATH;
    process.env.PATH = `${transport.fakeGitBin}${path.delimiter}${originalPath ?? ""}`;
    try {
      await expect(
        pushTaskBranchUpstreamIfConfigured({ gitRoot: fixture.root, branch: fixture.branch }),
      ).rejects.toThrow("Publication identity changed");
    } finally {
      process.env.PATH = originalPath;
    }
    expect(await readRemoteHead(fixture.root, remote.trim(), fixture.branch)).toBe(pinned.trim());
    expect(await git(["rev-parse", "HEAD"]).then((result) => result.stdout.trim())).toBe(
      changed.trim(),
    );
    const pushes = await readFile(transport.pushLogPath, "utf8").then((result) =>
      result
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[]),
    );
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toContain(`${pinned.trim()}:refs/heads/${fixture.branch}`);
  });

  it.each(["head", "ref", "fetch", "push", "destination", "exact"] as const)(
    "checks the reviewed Git binding before dispatch: %s",
    async (kind) => {
      const { root, branch } = await setupConstrainedRefspecBranch();
      const run = promisify(execFile);
      const git = async (...args: string[]) => {
        const { stdout } = await run("git", args, { cwd: root, env: cleanGitEnv() });
        return stdout.trim();
      };
      const remote = await git("remote", "get-url", "origin");
      const ref = `refs/heads/${branch}`;
      const head = await git("rev-parse", "HEAD");
      const other = await mkdtemp(path.join(os.tmpdir(), "agentplane-other-origin-"));
      await git("init", "--bare", other);
      const reviewed = { head, ref, fetch: remote, push: remote };
      if (kind === "head") await git("commit", "--allow-empty", "-m", "unreviewed");
      if (kind === "ref") reviewed.ref = "refs/heads/another";
      if (kind === "fetch" || kind === "push") reviewed[kind] = other;
      if (kind === "destination") await git("remote", "set-url", "origin", other);
      const result = pushTaskBranchUpstreamIfConfigured({ gitRoot: root, branch, reviewed });
      if (kind === "exact") await expect(result).resolves.toBe(true);
      else await expect(result).rejects.toThrow("Publication identity changed");
      expect(await readRemoteHead(root, remote, branch)).toBe(kind === "exact" ? head : "");
      expect(await readRemoteHead(root, other, branch)).toBe("");
    },
  );

  it("publishes a fast-forward with hooks and reconciles matching replay without pushing", async () => {
    const fixture = await setupConstrainedRefspecBranch();
    const run = promisify(execFile);
    const git = (args: string[]) => run("git", args, { cwd: fixture.root, env: cleanGitEnv() });
    const log = path.join(fixture.root, "hook.log");
    await writeFile(
      path.join(fixture.root, ".git/hooks/pre-push"),
      `#!/bin/sh\necho called >> "${log}"\n`,
      "utf8",
    );
    await chmod(path.join(fixture.root, ".git/hooks/pre-push"), 0o755);
    await pushTaskBranchUpstreamIfConfigured({ gitRoot: fixture.root, branch: fixture.branch });
    await git(["commit", "--allow-empty", "-m", "fast forward"]);
    await pushTaskBranchUpstreamIfConfigured({ gitRoot: fixture.root, branch: fixture.branch });
    const { stdout: remote } = await git(["remote", "get-url", "origin"]);
    const { stdout: head } = await git(["rev-parse", "HEAD"]);
    expect(await readRemoteHead(fixture.root, remote.trim(), fixture.branch)).toBe(head.trim());
    await pushTaskBranchUpstreamIfConfigured({ gitRoot: fixture.root, branch: fixture.branch });
    expect(await readFile(log, "utf8").then((result) => result.trim().split("\n"))).toHaveLength(2);
  });

  it("preserves a rejecting pre-push hook and leaves the remote unchanged", async () => {
    const fixture = await setupConstrainedRefspecBranch();
    const run = promisify(execFile);
    const git = (args: string[]) => run("git", args, { cwd: fixture.root, env: cleanGitEnv() });
    await pushTaskBranchUpstreamIfConfigured({ gitRoot: fixture.root, branch: fixture.branch });
    const { stdout: remote } = await git(["remote", "get-url", "origin"]);
    const before = await readRemoteHead(fixture.root, remote.trim(), fixture.branch);
    await git(["commit", "--allow-empty", "-m", "rejected advance"]);
    const hook = path.join(fixture.root, ".git/hooks/pre-push");
    const log = path.join(fixture.root, "rejected.log");
    await writeFile(hook, `#!/bin/sh\necho rejected >> "${log}"\nexit 1\n`, "utf8");
    await chmod(hook, 0o755);
    await expect(
      pushTaskBranchUpstreamIfConfigured({ gitRoot: fixture.root, branch: fixture.branch }),
    ).rejects.toThrow();
    expect(await readRemoteHead(fixture.root, remote.trim(), fixture.branch)).toBe(before);
    expect(await readFile(log, "utf8").then((result) => result.trim())).toBe("rejected");
  });

  it.each([false, true])(
    "reconciles an uncertain successful write or refuses ambiguous proof (%s)",
    async (ambiguousObservation) => {
      const fixture = await setupConstrainedRefspecBranch();
      const run = promisify(execFile);
      const { stdout: remote } = await run("git", ["remote", "get-url", "origin"], {
        cwd: fixture.root,
        env: cleanGitEnv(),
      });
      const transport = await installGithubPushTransport({
        root: fixture.root,
        remotePath: remote.trim(),
        branch: fixture.branch,
        uncertainSuccess: true,
        ambiguousObservation,
      });
      const originalPath = process.env.PATH;
      process.env.PATH = `${transport.fakeGitBin}${path.delimiter}${originalPath ?? ""}`;
      try {
        const publication = pushTaskBranchUpstreamIfConfigured({
          gitRoot: fixture.root,
          branch: fixture.branch,
        });
        if (ambiguousObservation)
          await expect(publication).rejects.toThrow("Invalid publication observation");
        else await expect(publication).resolves.toBe(true);
      } finally {
        process.env.PATH = originalPath;
      }
      const log = await readFile(transport.pushLogPath, "utf8").then((result) => result.trim());
      expect(log ? log.split("\n").length : 0).toBe(ambiguousObservation ? 0 : 1);
      const { stdout: head } = await run("git", ["rev-parse", "HEAD"], {
        cwd: fixture.root,
        env: cleanGitEnv(),
      });
      expect(await readRemoteHead(fixture.root, remote.trim(), fixture.branch)).toBe(
        ambiguousObservation ? "" : head.trim(),
      );
    },
  );

  it("materializes the tracking ref after publication with a constrained fetch refspec", async () => {
    const fixture = await setupConstrainedRefspecBranch();
    const execFileAsync = promisify(execFile);

    await expect(
      pushTaskBranchUpstreamIfConfigured({
        gitRoot: fixture.root,
        branch: fixture.branch,
      }),
    ).resolves.toBe(true);

    const [{ stdout: trackingHeadStdout }, { stdout: localHeadStdout }] = await Promise.all([
      execFileAsync("git", ["rev-parse", `refs/remotes/origin/${fixture.branch}`], {
        cwd: fixture.root,
        env: cleanGitEnv(),
      }),
      execFileAsync("git", ["rev-parse", fixture.branch], {
        cwd: fixture.root,
        env: cleanGitEnv(),
      }),
    ]);

    expect(trackingHeadStdout.trim()).toBe(localHeadStdout.trim());
  });

  it("refuses automatic rewriting of a rebased existing open PR branch", async () => {
    const fixture = await setupRewrittenOpenPrBranch("force-lease-success");
    await expectRejectedPublication(fixture, openPr);
    const execFileAsync = promisify(execFile);
    const { stdout: trackingHead } = await execFileAsync(
      "git",
      ["rev-parse", `refs/remotes/origin/${fixture.branch}`],
      { cwd: fixture.root, env: cleanGitEnv() },
    );
    expect(trackingHead.trim()).toBe(fixture.oldHead);
  });

  it("refuses rewrite publication when the task branch tracks the wrong upstream", async () => {
    const fixture = await setupRewrittenOpenPrBranch("wrong-upstream");
    const execFileAsync = promisify(execFile);
    await execFileAsync("git", ["config", `branch.${fixture.branch}.merge`, "refs/heads/main"], {
      cwd: fixture.root,
      env: cleanGitEnv(),
    });
    await expectRejectedPublication(fixture, openPr);
  });

  it("does not publish a requested branch when another branch is checked out", async () => {
    const fixture = await setupRewrittenOpenPrBranch("wrong-current-branch");
    const execFileAsync = promisify(execFile);
    await execFileAsync("git", ["checkout", "main"], {
      cwd: fixture.root,
      env: cleanGitEnv(),
    });
    const originalPath = process.env.PATH;
    process.env.PATH = `${fixture.fakeGitBin}${path.delimiter}${fixture.fakeGhBin}${path.delimiter}${originalPath ?? ""}`;
    try {
      await expect(
        pushTaskBranchUpstreamIfConfigured({
          gitRoot: fixture.root,
          branch: fixture.branch,
          baseBranch: "main",
          prNumber: 321,
        }),
      ).resolves.toBe(false);
    } finally {
      process.env.PATH = originalPath;
    }

    await expect(readRemoteHead(fixture.root, fixture.remotePath, fixture.branch)).resolves.toBe(
      fixture.oldHead,
    );
  });

  it("refuses rewrite publication when origin fetch and push target different repositories", async () => {
    const fixture = await setupRewrittenOpenPrBranch("mismatched-push-repository");
    const { fakeGitBin, pushLogPath } = await installGithubPushTransport({
      root: fixture.root,
      remotePath: fixture.remotePath,
      branch: fixture.branch,
      advertisedPushUrl: "git@github.com:other/repo.git",
    });
    await expectRejectedPublication({ ...fixture, fakeGitBin }, openPr);
    const pushLogText = await readFile(pushLogPath, "utf8");
    expect(pushLogText).not.toContain("--force-with-lease=");
  });

  it("refuses rewrite publication when the provider head differs from the remote head", async () => {
    const fixture = await setupRewrittenOpenPrBranch("mismatched-provider-head");
    const providerHead = "f".repeat(40);
    expect(providerHead).not.toBe(fixture.oldHead);
    const { fakeBin: mismatchedGhBin } = await installFakeGhPrApi({
      scenarioName: "mismatched-provider-head-response",
      branch: fixture.branch,
      existingResponse: [
        {
          number: 321,
          html_url: "https://github.com/example/repo/pull/321",
          state: "open",
          merged_at: null,
          merge_commit_sha: null,
          head: { ref: fixture.branch, sha: providerHead },
          base: { ref: "main" },
        },
      ],
      createResponse: {},
    });
    await expectRejectedPublication({ ...fixture, fakeGhBin: mismatchedGhBin }, openPr);
  });

  it("refuses rewrite publication for a closed PR", async () => {
    const fixture = await setupRewrittenOpenPrBranch("closed-provider-pr");
    const { fakeBin: closedGhBin } = await installFakeGhPrApi({
      scenarioName: "closed-provider-pr-response",
      branch: fixture.branch,
      existingResponse: [
        {
          number: 321,
          html_url: "https://github.com/example/repo/pull/321",
          state: "closed",
          merged_at: null,
          merge_commit_sha: null,
          head: { ref: fixture.branch, sha: fixture.oldHead },
          base: { ref: "main" },
        },
      ],
      createResponse: {},
    });
    await expectRejectedPublication({ ...fixture, fakeGhBin: closedGhBin }, openPr);
  });

  it("refuses rewrite publication when no matching PR exists", async () => {
    const fixture = await setupRewrittenOpenPrBranch("missing-provider-pr");
    const { fakeBin: missingGhBin } = await installFakeGhPrApi({
      scenarioName: "missing-provider-pr-response",
      branch: fixture.branch,
      existingResponse: [],
      createResponse: {},
    });
    await expectRejectedPublication({ ...fixture, fakeGhBin: missingGhBin }, openPr);
  });

  it("refuses automatic orphan rewriting even for current Task artifacts", async () => {
    const fixture = await setupRewrittenOpenPrBranch("orphan-task-artifacts", {
      changedPath: ".agentplane/tasks/T-LEASE/README.md",
    });
    const { fakeBin: missingGhBin } = await installFakeGhPrApi({
      scenarioName: "orphan-task-artifacts-response",
      branch: fixture.branch,
      existingResponse: [],
      createResponse: {},
    });
    await expectRejectedPublication({ ...fixture, fakeGhBin: missingGhBin }, orphanTask);
    const pushLogText = await readFile(fixture.pushLogPath, "utf8");
    expect(pushLogText).not.toContain(
      `--force-with-lease=refs/heads/${fixture.branch}:${fixture.oldHead}`,
    );
    expect(pushLogText).not.toContain('"--force"');
  });

  it("refuses orphan branch replacement when source files diverge", async () => {
    const fixture = await setupRewrittenOpenPrBranch("orphan-source-divergence", {
      changedPath: "src/index.ts",
    });
    const { fakeBin: missingGhBin } = await installFakeGhPrApi({
      scenarioName: "orphan-source-divergence-response",
      branch: fixture.branch,
      existingResponse: [],
      createResponse: {},
    });
    await expectRejectedPublication({ ...fixture, fakeGhBin: missingGhBin }, orphanTask);
    const pushLogText = await readFile(fixture.pushLogPath, "utf8");
    expect(pushLogText).not.toContain("--force-with-lease=");
  });

  it("refuses orphan branch replacement when provider evidence is unavailable", async () => {
    const fixture = await setupRewrittenOpenPrBranch("orphan-provider-unavailable", {
      changedPath: ".agentplane/tasks/T-LEASE/README.md",
    });
    const { fakeBin: unavailableGhBin } = await installFakeGhPrApi({
      scenarioName: "orphan-provider-unavailable-response",
      branch: fixture.branch,
      existingResponse: [],
      createResponse: {},
      rejectEnvKey: "AGENTPLANE_TEST_PROVIDER_UNAVAILABLE",
      rejectEnvValue: "1",
    });
    const originalPath = process.env.PATH;
    const originalProviderState = process.env.AGENTPLANE_TEST_PROVIDER_UNAVAILABLE;
    process.env.PATH = `${fixture.fakeGitBin}${path.delimiter}${unavailableGhBin}${path.delimiter}${originalPath ?? ""}`;
    process.env.AGENTPLANE_TEST_PROVIDER_UNAVAILABLE = "1";
    try {
      await expect(
        pushTaskBranchUpstreamIfConfigured({
          gitRoot: fixture.root,
          branch: fixture.branch,
          baseBranch: "main",
          taskId: "T-LEASE",
          workflowDir: ".agentplane/tasks",
          tasksPath: ".agentplane/tasks.json",
        }),
      ).rejects.toThrow();
    } finally {
      process.env.PATH = originalPath;
      if (originalProviderState === undefined) {
        delete process.env.AGENTPLANE_TEST_PROVIDER_UNAVAILABLE;
      } else {
        process.env.AGENTPLANE_TEST_PROVIDER_UNAVAILABLE = originalProviderState;
      }
    }

    await expect(readRemoteHead(fixture.root, fixture.remotePath, fixture.branch)).resolves.toBe(
      fixture.oldHead,
    );
  });

  it("refuses orphan branch replacement when provider evidence is ambiguous", async () => {
    const fixture = await setupRewrittenOpenPrBranch("orphan-provider-ambiguous", {
      changedPath: ".agentplane/tasks/T-LEASE/README.md",
    });
    const providerRecord = (number: number) => ({
      number,
      html_url: `https://github.com/example/repo/pull/${number}`,
      state: "open",
      merged_at: null,
      merge_commit_sha: null,
      head: { ref: fixture.branch, sha: fixture.oldHead },
      base: { ref: "main" },
    });
    const { fakeBin: ambiguousGhBin } = await installFakeGhPrApi({
      scenarioName: "orphan-provider-ambiguous-response",
      branch: fixture.branch,
      existingResponse: [providerRecord(321), providerRecord(322)],
      createResponse: {},
    });
    await expectRejectedPublication({ ...fixture, fakeGhBin: ambiguousGhBin }, orphanTask);
  });

  it("refuses orphan branch replacement when fetch and push target different repositories", async () => {
    const fixture = await setupRewrittenOpenPrBranch("orphan-mismatched-repository", {
      changedPath: ".agentplane/tasks/T-LEASE/README.md",
    });
    const { fakeBin: missingGhBin } = await installFakeGhPrApi({
      scenarioName: "orphan-mismatched-repository-response",
      branch: fixture.branch,
      existingResponse: [],
      createResponse: {},
    });
    const { fakeGitBin, pushLogPath } = await installGithubPushTransport({
      root: fixture.root,
      remotePath: fixture.remotePath,
      branch: fixture.branch,
      advertisedPushUrl: "git@github.com:other/repo.git",
    });
    await expectRejectedPublication(
      { ...fixture, fakeGitBin, fakeGhBin: missingGhBin },
      orphanTask,
    );
    const pushLogText = await readFile(pushLogPath, "utf8");
    expect(pushLogText).not.toContain("--force-with-lease=");
  });

  it("refuses orphan branch replacement when the observed remote object is unavailable", async () => {
    const fixture = await setupRewrittenOpenPrBranch("orphan-missing-object", {
      changedPath: ".agentplane/tasks/T-LEASE/README.md",
    });
    const { fakeBin: missingGhBin } = await installFakeGhPrApi({
      scenarioName: "orphan-missing-object-response",
      branch: fixture.branch,
      existingResponse: [],
      createResponse: {},
    });
    const { fakeGitBin, pushLogPath } = await installGithubPushTransport({
      root: fixture.root,
      remotePath: fixture.remotePath,
      branch: fixture.branch,
      advertisedRemoteHead: "f".repeat(40),
    });
    await expectRejectedPublication(
      { ...fixture, fakeGitBin, fakeGhBin: missingGhBin },
      orphanTask,
    );
    const pushLogText = await readFile(pushLogPath, "utf8");
    expect(pushLogText).not.toContain("--force-with-lease=");
  });

  it("fails closed when an orphan branch moves after observation", async () => {
    const fixture = await setupRewrittenOpenPrBranch("orphan-force-lease-race", {
      changedPath: ".agentplane/tasks/T-LEASE/README.md",
    });
    const execFileAsync = promisify(execFile);
    await execFileAsync("git", ["checkout", "-b", "orphan-race-head", fixture.oldHead], {
      cwd: fixture.root,
      env: cleanGitEnv(),
    });
    await execFileAsync("git", ["commit", "--allow-empty", "-m", "feat concurrent orphan head"], {
      cwd: fixture.root,
      env: cleanGitEnv(),
    });
    const { stdout: raceHeadStdout } = await execFileAsync("git", ["rev-parse", "HEAD"], {
      cwd: fixture.root,
      env: cleanGitEnv(),
    });
    const raceHead = raceHeadStdout.trim();
    await execFileAsync("git", ["push", "origin", "HEAD:refs/heads/orphan-race-seed"], {
      cwd: fixture.root,
      env: cleanGitEnv(),
    });
    await execFileAsync("git", ["checkout", fixture.branch], {
      cwd: fixture.root,
      env: cleanGitEnv(),
    });
    const { fakeBin: missingGhBin } = await installFakeGhPrApi({
      scenarioName: "orphan-force-lease-race-response",
      branch: fixture.branch,
      existingResponse: [],
      createResponse: {},
    });
    const { fakeGitBin, pushLogPath } = await installGithubPushTransport({
      root: fixture.root,
      remotePath: fixture.remotePath,
      branch: fixture.branch,
      raceHead,
    });
    await expectRejectedPublication(
      { ...fixture, fakeGitBin, fakeGhBin: missingGhBin },
      orphanTask,
      raceHead,
    );
    const pushLogText = await readFile(pushLogPath, "utf8");
    expect(pushLogText).not.toContain(
      `--force-with-lease=refs/heads/${fixture.branch}:${fixture.oldHead}`,
    );
    expect(pushLogText).not.toContain('"--force"');
  });

  it("fails closed when the remote branch moves after observation", async () => {
    const fixture = await setupRewrittenOpenPrBranch("force-lease-race");
    const execFileAsync = promisify(execFile);
    await execFileAsync("git", ["checkout", "-b", "race-head", fixture.oldHead], {
      cwd: fixture.root,
      env: cleanGitEnv(),
    });
    await execFileAsync("git", ["commit", "--allow-empty", "-m", "feat concurrent remote head"], {
      cwd: fixture.root,
      env: cleanGitEnv(),
    });
    const { stdout: raceHeadStdout } = await execFileAsync("git", ["rev-parse", "HEAD"], {
      cwd: fixture.root,
      env: cleanGitEnv(),
    });
    const raceHead = raceHeadStdout.trim();
    await execFileAsync("git", ["push", "origin", "HEAD:refs/heads/race-seed"], {
      cwd: fixture.root,
      env: cleanGitEnv(),
    });
    await execFileAsync("git", ["checkout", fixture.branch], {
      cwd: fixture.root,
      env: cleanGitEnv(),
    });
    const { fakeGitBin, pushLogPath } = await installGithubPushTransport({
      root: fixture.root,
      remotePath: fixture.remotePath,
      branch: fixture.branch,
      raceHead,
    });

    await expectRejectedPublication({ ...fixture, fakeGitBin }, openPr, raceHead);
    const pushLogText = await readFile(pushLogPath, "utf8");
    const pushes = pushLogText
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    expect(pushes.every((args) => !args.some((arg) => arg.startsWith("--force")))).toBe(true);
  });

  it("fails closed when source HEAD changes before push", async () => {
    const fixture = await setupRewrittenOpenPrBranch("force-lease-source-race");
    const execFileAsync = promisify(execFile);
    await execFileAsync("git", ["checkout", "-b", "unobserved-source-head", fixture.localHead], {
      cwd: fixture.root,
      env: cleanGitEnv(),
    });
    await execFileAsync("git", ["commit", "--allow-empty", "-m", "feat unobserved source head"], {
      cwd: fixture.root,
      env: cleanGitEnv(),
    });
    const { stdout: sourceRaceHeadStdout } = await execFileAsync("git", ["rev-parse", "HEAD"], {
      cwd: fixture.root,
      env: cleanGitEnv(),
    });
    const sourceRaceHead = sourceRaceHeadStdout.trim();
    await execFileAsync("git", ["checkout", fixture.branch], {
      cwd: fixture.root,
      env: cleanGitEnv(),
    });
    const { fakeGitBin, pushLogPath } = await installGithubPushTransport({
      root: fixture.root,
      remotePath: fixture.remotePath,
      branch: fixture.branch,
      sourceRaceHead,
    });

    await expectRejectedPublication({ ...fixture, fakeGitBin }, openPr);
    const { stdout: finalLocalHeadStdout } = await execFileAsync("git", ["rev-parse", "HEAD"], {
      cwd: fixture.root,
      env: cleanGitEnv(),
    });
    expect(finalLocalHeadStdout.trim()).toBe(sourceRaceHead);

    const pushLogText = await readFile(pushLogPath, "utf8");
    const pushes = pushLogText
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    expect(pushes.every((args) => !args.some((arg) => arg.startsWith("--force")))).toBe(true);
  });
});
