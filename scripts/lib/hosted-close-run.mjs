import { execFileSync } from "node:child_process";

function get(path) {
  return JSON.parse(execFileSync("gh", ["api", path], { encoding: "utf8" }));
}

const isSha = (value) => typeof value === "string" && /^[a-f0-9]{40}$/u.test(value);

function mainMerge(root, sha, read) {
  const associated = read(`${root}/commits/${sha}/pulls?per_page=100`);
  if (!Array.isArray(associated) || associated.length >= 100) {
    throw new Error("Incomplete PR association");
  }
  const matches = associated.filter((pr) => pr.merge_commit_sha === sha && pr.merged_at);
  if (matches.length === 0) return null;
  if (matches.length !== 1) throw new Error("Ambiguous PR association");
  const [pr] = matches;
  return { number: pr.number, sha, base: "main", head: pr.head };
}

// Neither the signal title nor the workflow's PR list grants authority.
// Only a fresh, matching GitHub pull request can supply the closure event.
export function resolveHostedRun(repository, event, read = get) {
  const run = event.workflow_run;
  if (
    !/^[\w.-]+\/[\w.-]+$/u.test(repository) ||
    event.repository?.full_name !== repository ||
    event.repository.default_branch !== "main" ||
    event.action !== "completed" ||
    run?.conclusion !== "success" ||
    run.head_repository?.full_name !== repository ||
    !isSha(run.head_sha)
  )
    return null;

  const root = `repos/${repository}`;
  let expected;
  if (
    run.path === ".github/workflows/ci.yml" &&
    run.event === "push" &&
    run.head_branch === "main"
  ) {
    expected = mainMerge(root, run.head_sha, read);
    if (!expected) return null;
  } else if (
    run.path === ".github/workflows/task-merge-signal.yml" &&
    run.event === "pull_request"
  ) {
    const match = /^merged ([1-9]\d*) ([a-f0-9]{40}) (\S+)$/u.exec(run.display_title);
    if (!match || match[3] === "main") return null;
    expected = {
      number: Number(match[1]),
      sha: match[2],
      base: match[3],
      head: { ref: run.head_branch, sha: run.head_sha },
    };
  } else return null;

  if (!Number.isSafeInteger(expected.number) || expected.number <= 0)
    throw new Error("Invalid PR number");
  const pr = read(`${root}/pulls/${expected.number}`);
  if (pr.head?.repo?.full_name !== repository) return null;
  const sourceMatches = pr.head.sha === expected.head?.sha && pr.head.ref === expected.head?.ref;
  const mergedRefMatches =
    run.event === "pull_request" &&
    run.head_branch === expected.base &&
    run.head_sha === expected.sha;
  if (
    pr.number !== expected.number ||
    pr.state !== "closed" ||
    pr.merged !== true ||
    !pr.merged_at ||
    pr.merge_commit_sha !== expected.sha ||
    pr.base?.ref !== expected.base ||
    pr.base.repo?.full_name !== repository ||
    !isSha(pr.head.sha) ||
    (!sourceMatches && !mergedRefMatches) ||
    typeof pr.head.ref !== "string"
  )
    throw new Error("Merged PR does not match the workflow run");
  return { repository: { full_name: repository }, pull_request: pr };
}
