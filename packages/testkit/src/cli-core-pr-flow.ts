/* eslint-disable unicorn/prefer-export-from */
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it, onTestFinished, vi } from "vitest";
import type { ResolvedProject } from "@agentplaneorg/core/project";
import { defaultConfig } from "@agentplaneorg/core/config";
import { extractTaskSuffix, validateCommitSubject } from "@agentplaneorg/core/commit";
import { readTask, renderTaskReadme } from "@agentplaneorg/core/tasks";

import {
  filterAgentsByWorkflow,
  loadAgentTemplates,
  loadAgentsTemplate,
  prompts,
  resolveUpdateCheckCachePath,
  runCli,
} from "./agentplane-internal.js";
import {
  approveTaskPlan,
  captureStdIO,
  cleanGitEnv,
  commitPathsIfChanged,
  commitAll,
  configureGitUser,
  createUpgradeBundle,
  getAgentplaneHome,
  gitBranchExists,
  installRunCliIntegrationHarness,
  runCliSilent,
  mkGitRepoRoot,
  mkGitRepoRootWithBranch,
  mkGitRepoRootWithCommit,
  mkTempDir,
  pathExists,
  stageGitignoreIfPresent,
  installFakeGhPrApi,
  installFakeGhPrApiRequiringPublishedPacketHead,
  installFakeGhPrLookup,
  stubTaskBackend,
  writeConfig,
  writeDefaultConfig,
  recordVerificationOk,
} from "@agentplane/testkit";

installRunCliIntegrationHarness();

const PR_FLOW_INTEGRATION_TIMEOUT_MS = 180_000;
const PR_FLOW_LONG_TIMEOUT_MS = 240_000;

async function setConcreteVerifySteps(root: string, taskId: string): Promise<void> {
  await runCliSilent([
    "task",
    "doc",
    "set",
    taskId,
    "--section",
    "Verify Steps",
    "--text",
    "Run verify for this task. Expected: verification records successfully and PR artifacts stay coherent.",
    "--root",
    root,
  ]);
}

const quote = (arg: string) => `'${arg.replaceAll("'", "'\"'\"'")}'`;

async function configurePushableOrigin(root: string): Promise<string> {
  const execFileAsync = promisify(execFile);
  const publishRemotePath = await mkTempDir();
  const options = { cwd: root, env: cleanGitEnv() };
  await execFileAsync("git", ["init", "--bare", publishRemotePath], options);
  const { stdout } = await execFileAsync("git", ["remote", "get-url", "origin"], options);
  const windows = process.platform === "win32";
  const location = await execFileAsync(windows ? "where" : "which", ["git"], options);
  const git = location.stdout.trim().split(/\r?\n/u)[0]!;
  // Keep the hosted identity intact. Route only Git transport to the bare fixture.
  const bin = await mkTempDir();
  const launcher = path.join(bin, windows ? "git.cmd" : "git");
  const rule = `url.${publishRemotePath}.insteadOf=${stdout.trim()}`;
  await writeFile(
    launcher,
    windows
      ? `@echo off\r\nfor %%c in (push fetch ls-remote) do if "%1"=="%%c" goto transport\r\n"${git}" %*\r\nexit /b %errorlevel%\r\n:transport\r\n"${git}" -c "${rule}" %*\r\n`
      : `#!/bin/sh\ncase "$1" in push|fetch|ls-remote) set -- -c ${quote(rule)} "$@" ;; esac\nexec ${quote(git)} "$@"\n`,
  );
  if (!windows) await chmod(launcher, 0o755);
  const previous = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${previous ?? ""}`;
  onTestFinished(() => {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  });
  return publishRemotePath;
}

function branchPrArtifactFixture(
  root: string,
  taskId: string,
): {
  prDir: string;
  diffstatPath: string;
  githubBodyPath: string;
  githubTitlePath: string;
  metaPath: string;
  notesPath: string;
  reviewPath: string;
  verifyLogPath: string;
  readMeta: <T = Record<string, unknown>>() => Promise<T>;
  readReview: () => Promise<string>;
  readGithubBody: () => Promise<string>;
} {
  const prDir = path.join(root, ".agentplane", "tasks", taskId, "pr");
  const metaPath = path.join(prDir, "meta.json");
  const reviewPath = path.join(prDir, "review.md");
  const githubBodyPath = path.join(prDir, "github-body.md");
  return {
    prDir,
    diffstatPath: path.join(prDir, "diffstat.txt"),
    githubBodyPath,
    githubTitlePath: path.join(prDir, "github-title.txt"),
    metaPath,
    notesPath: path.join(prDir, "notes.jsonl"),
    reviewPath,
    verifyLogPath: path.join(prDir, "verify.log"),
    readMeta: async <T = Record<string, unknown>>() =>
      JSON.parse(await readFile(metaPath, "utf8")) as T,
    readReview: () => readFile(reviewPath, "utf8"),
    readGithubBody: () => readFile(githubBodyPath, "utf8"),
  };
}

export {
  PR_FLOW_INTEGRATION_TIMEOUT_MS,
  PR_FLOW_LONG_TIMEOUT_MS,
  approveTaskPlan,
  branchPrArtifactFixture,
  captureStdIO,
  chmod,
  cleanGitEnv,
  commitAll,
  commitPathsIfChanged,
  configureGitUser,
  configurePushableOrigin,
  createUpgradeBundle,
  defaultConfig,
  execFile,
  expect,
  extractTaskSuffix,
  filterAgentsByWorkflow,
  getAgentplaneHome,
  gitBranchExists,
  it,
  loadAgentTemplates,
  loadAgentsTemplate,
  mkdir,
  mkGitRepoRoot,
  mkGitRepoRootWithBranch,
  mkGitRepoRootWithCommit,
  mkTempDir,
  mkdtemp,
  os,
  path,
  pathExists,
  promisify,
  prompts,
  readFile,
  readFileSync,
  readTask,
  realpath,
  readdir,
  recordVerificationOk,
  renderTaskReadme,
  resolveUpdateCheckCachePath,
  rm,
  runCli,
  runCliSilent,
  setConcreteVerifySteps,
  stageGitignoreIfPresent,
  stubTaskBackend,
  validateCommitSubject,
  vi,
  writeConfig,
  writeDefaultConfig,
  writeFile,
  installFakeGhPrApi,
  installFakeGhPrApiRequiringPublishedPacketHead,
  installFakeGhPrLookup,
};
export type { ResolvedProject };
