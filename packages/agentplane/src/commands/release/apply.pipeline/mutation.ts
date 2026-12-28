import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, rename, unlink } from "node:fs/promises";
import path from "node:path";

import { extractTaskSuffix } from "@agentplaneorg/core/commit";
import { loadConfig } from "@agentplaneorg/core/config";
import { execFileAsync } from "@agentplaneorg/core/process";
import { gitEnv, GitContext, parseTaskIdFromBranch } from "@agentplaneorg/core/git";
import { appendDcoSignoff } from "../../guard/impl/dco.js";
import { readStableRegularFileNoFollow } from "../../../shared/stable-file.js";
import {
  cleanHookEnv,
  maybePersistExpectedCliVersion,
  maybeRefreshGeneratedReference,
  maybeUpdateBunLockfile,
  packageDependencyExists,
  replaceAgentplanePackageMetadata,
  replaceAcrExampleVersionInFile,
  replacePackageDependencyVersion,
  replacePackageVersionInFile,
  replaceRecipesRuntimeVersionInFile,
} from "../apply.mutation.js";
import { fileExists } from "../apply.preflight.plan.js";
import type { ReleaseCommandMutation, ReleaseCommandState } from "../apply.types.js";
import { emitReleaseLine } from "./shared.js";

async function restoreCompatibilityCandidate(
  candidatePath: string,
  previous: Buffer,
  previousMode: number,
): Promise<void> {
  const temporaryPath = `${candidatePath}.${randomUUID()}.tmp`;
  let temporaryExists = false;
  try {
    const original = await lstat(candidatePath, { bigint: true });
    if (original.isSymbolicLink() || !original.isFile()) {
      throw new Error("Compatibility candidate changed to a non-regular file before rollback");
    }
    const handle = await open(
      temporaryPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    temporaryExists = true;
    try {
      await handle.writeFile(previous);
      // Creation modes are filtered by umask; restore the saved mode on the open file.
      await handle.chmod(previousMode);
    } finally {
      await handle.close();
    }
    const current = await lstat(candidatePath, { bigint: true });
    if (
      current.isSymbolicLink() ||
      !current.isFile() ||
      current.dev !== original.dev ||
      current.ino !== original.ino
    ) {
      throw new Error("Compatibility candidate changed before rollback");
    }
    await rename(temporaryPath, candidatePath);
    temporaryExists = false;
  } finally {
    if (temporaryExists) {
      await unlink(temporaryPath).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      });
    }
  }
}

async function applyReleaseMutation(opts: {
  agentplaneDir: string;
  gitRoot: string;
  git: GitContext;
  notesPath: string;
  corePkgPath: string;
  agentplanePkgPath: string;
  recipesPkgPath: string;
  testkitPkgPath: string;
  nextTag: string;
  nextVersion: string;
  route: ReleaseCommandState["route"];
  taskBranchPrefix: string;
}): Promise<ReleaseCommandMutation> {
  let releaseCommit: { hash: string; subject: string } | null = null;
  const recipesRuntimeVersionPath = path.join(path.dirname(opts.recipesPkgPath), "src", "index.ts");
  const acrExamplePath = path.join(opts.gitRoot, "packages/spec/examples/acr.json");
  const shouldUpdateRecipesRuntimeVersion = await fileExists(recipesRuntimeVersionPath);
  const shouldUpdateAcrExample = await fileExists(acrExamplePath);
  await Promise.all([
    replacePackageVersionInFile(opts.corePkgPath, opts.nextVersion),
    replacePackageVersionInFile(opts.recipesPkgPath, opts.nextVersion),
    replaceAgentplanePackageMetadata(opts.agentplanePkgPath, opts.nextVersion),
    shouldUpdateRecipesRuntimeVersion
      ? replaceRecipesRuntimeVersionInFile(recipesRuntimeVersionPath, opts.nextVersion)
      : Promise.resolve(),
    shouldUpdateAcrExample
      ? replaceAcrExampleVersionInFile(acrExamplePath, opts.nextVersion)
      : Promise.resolve(),
  ]);
  // Serialize edits to recipes/package.json after its version write above.
  if (await packageDependencyExists(opts.recipesPkgPath, "@agentplaneorg/core")) {
    await replacePackageDependencyVersion(
      opts.recipesPkgPath,
      "@agentplaneorg/core",
      opts.nextVersion,
    );
  }
  const shouldUpdateTestkitAgentplaneDependency =
    (await fileExists(opts.testkitPkgPath)) &&
    (await packageDependencyExists(opts.testkitPkgPath, "agentplane"));
  const shouldUpdateTestkitCoreDependency =
    (await fileExists(opts.testkitPkgPath)) &&
    (await packageDependencyExists(opts.testkitPkgPath, "@agentplaneorg/core"));
  if (shouldUpdateTestkitAgentplaneDependency) {
    await replacePackageDependencyVersion(opts.testkitPkgPath, "agentplane", opts.nextVersion);
  }
  if (shouldUpdateTestkitCoreDependency) {
    await replacePackageDependencyVersion(
      opts.testkitPkgPath,
      "@agentplaneorg/core",
      opts.nextVersion,
    );
  }

  const expectedCliVersionPersisted = await maybePersistExpectedCliVersion(
    opts.agentplaneDir,
    opts.nextVersion,
  );
  await maybeUpdateBunLockfile(opts.gitRoot, fileExists);
  const generatedReferenceExists = await maybeRefreshGeneratedReference(opts.gitRoot, fileExists);

  const scriptsDir = path.join(opts.gitRoot, "scripts");
  const baselineDir = path.join(scriptsDir, "baselines");
  let candidateNames: string[] = [];
  try {
    for (const directory of [scriptsDir, baselineDir]) {
      const stat = await lstat(directory);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error("Compatibility candidate directory must be a regular repository directory");
      }
    }
    const entries = await readdir(baselineDir);
    candidateNames = entries.filter((name) => name.endsWith("-compatibility-candidate.json"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (candidateNames.length > 1) {
    throw new Error("Multiple compatibility candidates require an unambiguous release contract");
  }
  const compatibilityCandidate = candidateNames[0]
    ? `scripts/baselines/${candidateNames[0]}`
    : null;
  const capturePath = path.join(opts.gitRoot, "scripts/bench/capture-compatibility-candidate.mjs");
  const checkPath = path.join(
    opts.gitRoot,
    "scripts/checks/check-compatibility-contract-baseline.mjs",
  );
  if (compatibilityCandidate) {
    if (!(await fileExists(capturePath)) || !(await fileExists(checkPath))) {
      throw new Error("Compatibility candidate requires its capture and validation scripts");
    }
    const candidatePath = path.join(opts.gitRoot, compatibilityCandidate);
    const candidateStat = await lstat(candidatePath);
    if (candidateStat.isSymbolicLink() || !candidateStat.isFile()) {
      throw new Error("Compatibility candidate must be a regular repository file");
    }
    const previousCandidate = await readStableRegularFileNoFollow(
      candidatePath,
      "compatibility candidate",
    );
    try {
      await execFileAsync(
        process.execPath,
        [capturePath, "--write", "--candidate-path", compatibilityCandidate],
        { cwd: opts.gitRoot },
      );
      await execFileAsync(
        process.execPath,
        [checkPath, "--candidate-path", compatibilityCandidate],
        { cwd: opts.gitRoot },
      );
    } catch (error) {
      try {
        await restoreCompatibilityCandidate(
          candidatePath,
          previousCandidate,
          candidateStat.mode & 0o777,
        );
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], "Compatibility candidate rollback failed");
      }
      throw error;
    }
  }

  const stagePaths = [
    "packages/core/package.json",
    "packages/agentplane/package.json",
    "packages/recipes/package.json",
    path.relative(opts.gitRoot, opts.notesPath),
  ];
  if (compatibilityCandidate) stagePaths.push(compatibilityCandidate);
  if (shouldUpdateRecipesRuntimeVersion) {
    stagePaths.push("packages/recipes/src/index.ts");
  }
  if (shouldUpdateTestkitAgentplaneDependency || shouldUpdateTestkitCoreDependency) {
    stagePaths.push("packages/testkit/package.json");
  }
  if (shouldUpdateAcrExample) {
    stagePaths.push("packages/spec/examples/acr.json");
  }
  if (expectedCliVersionPersisted) {
    stagePaths.push(".agentplane/WORKFLOW.md");
  }
  if (generatedReferenceExists) {
    stagePaths.push("docs/reference/generated-reference.mdx");
  }
  if (await fileExists(path.join(opts.gitRoot, "bun.lock"))) {
    stagePaths.push("bun.lock");
  }
  const taskId =
    opts.route.kind === "release_candidate"
      ? parseTaskIdFromBranch(opts.taskBranchPrefix, opts.route.current_branch)
      : null;
  await opts.git.stage(stagePaths);

  const staged = await opts.git.statusStagedPaths();
  if (staged.length === 0) {
    emitReleaseLine("No changes to commit.");
    return { releaseCommit };
  }

  const subject = taskId
    ? `✨ ${extractTaskSuffix(taskId)} release: publish ${opts.nextTag}`
    : `✨ release: publish ${opts.nextTag}`;
  const loaded = await loadConfig(opts.agentplaneDir);
  const body = appendDcoSignoff({ config: loaded.config, body: undefined });
  await opts.git.commit({ message: subject, body, env: cleanHookEnv() });
  const { stdout: headHash } = await execFileAsync("git", ["rev-parse", "HEAD"], {
    cwd: opts.gitRoot,
    env: gitEnv(),
  });
  releaseCommit = { hash: String(headHash ?? "").trim(), subject };
  return { releaseCommit };
}

export async function runReleaseCommandExecute(
  state: ReleaseCommandState,
): Promise<ReleaseCommandMutation> {
  const git = new GitContext({ gitRoot: state.gitRoot });
  return await applyReleaseMutation({
    agentplaneDir: state.resolved.agentplaneDir,
    gitRoot: state.gitRoot,
    git,
    notesPath: state.notesPath,
    corePkgPath: state.corePkgPath,
    agentplanePkgPath: state.agentplanePkgPath,
    recipesPkgPath: state.recipesPkgPath,
    testkitPkgPath: state.testkitPkgPath,
    nextTag: state.plan.nextTag,
    nextVersion: state.plan.nextVersion,
    route: state.route,
    taskBranchPrefix: state.taskBranchPrefix,
  });
}
