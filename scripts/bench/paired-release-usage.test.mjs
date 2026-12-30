import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { digest } from "./internal/paired-m05/contract.mjs";
import { buildSyntheticReleaseUsageReport } from "./paired-release-usage.mjs";

const verifier = `sha256:${"a".repeat(64)}`;
const outcome = `sha256:${"b".repeat(64)}`;
const verifiedVerdict = { verified: true, outcome_digest: outcome };
const configuration = {
  baseline: "synthetic-base",
  endpoint: "fixture-endpoint",
  model: "fixture-model",
  reasoning_effort: "fixture-effort",
  verifier_digest: verifier,
};
const expectedRatios = {
  candidate_to_previous: 0.6,
  candidate_to_minimal: 0.75,
  previous_to_minimal: 1.25,
};
const noRatios = Object.fromEntries(Object.keys(expectedRatios).map((key) => [key, null]));

function assignment(arm, entries, pair = "task-1") {
  const id = `${pair}/${arm}`;
  const runId = `run/${id}`;
  const scheduled = { id, pair_id: pair, arm, configuration: { ...configuration } };
  const run = {
    assignment_id: id,
    run_id: runId,
    result_digest: digest({ runId, artifact: "synthetic result" }),
    implementation_episode_id: "execute",
    configuration: { ...configuration },
    status: "completed",
    attempts: entries.map(([role, total, status = "completed", retry = 0], index) => ({
      id: `${id}/${index}`,
      assignment_id: id,
      run_id: runId,
      episode_id: role === "EXECUTOR" ? "execute" : role.toLowerCase(),
      role,
      status,
      retry,
      configuration: { ...configuration },
      usage: {
        inputTokens: total - 4,
        outputTokens: 4,
        cachedInputTokens: 3,
        reasoningOutputTokens: 2,
        totalTokens: total,
      },
      process_bytes: index + 10,
    })),
  };
  return { scheduled, run };
}

function fixture(pair = "task-1") {
  const entries = [
    assignment("minimal_agent", [["EXECUTOR", 120]], pair),
    assignment(
      "previous_release",
      [
        ["EXECUTOR", 25, "failed"],
        ["EXECUTOR", 125, "completed", 1],
      ],
      pair,
    ),
    assignment(
      "candidate",
      [
        ["PLANNER", 10],
        ["EXECUTOR", 20, "failed"],
        ["EXECUTOR", 40, "completed", 1],
        ["EVALUATOR", 20],
      ],
      pair,
    ),
  ];
  const schedule = entries.map((entry) => entry.scheduled);
  const runs = entries.map((entry) => entry.run);
  const observations = runs.map(({ assignment_id, run_id, attempts }) => ({
    assignment_id,
    run_id,
    complete: true,
    calls: attempts.map(({ id, episode_id, role, retry, status }) => ({
      id,
      assignment_id,
      run_id,
      episode_id,
      role,
      retry,
      status,
    })),
  }));
  function receipt(index, verdict = verifiedVerdict) {
    const { assignment_id, run_id, status, result_digest, implementation_episode_id } = runs[index];
    return {
      assignment_id,
      verifier_digest: verifier,
      ...verdict,
      subject_digest: digest({
        scheduled: schedule[index],
        observation: observations[index],
        run_id,
        status,
        result_digest,
        implementation_episode_id,
      }),
    };
  }
  const outcomeReceipts = runs.map((_, index) => receipt(index));
  const evidence = { schedule, observations, runs, outcomeReceipts };
  return {
    ...evidence,
    receipt,
    build: () => buildSyntheticReleaseUsageReport(evidence),
  };
}

test("all assigned attempts contribute to one independently accepted outcome per arm", () => {
  const { build } = fixture();
  const report = build();
  assert.equal(report.synthetic, true);
  assert.deepEqual(report.synthetic_ratios, expectedRatios);
  assert.deepEqual(
    Object.values(report.arms).map((arm) => arm.total_tokens),
    [120, 150, 90],
  );
  assert.deepEqual(
    Object.values(report.arms).map((arm) => arm.accepted),
    [1, 1, 1],
  );
  const candidate = report.assignments[2];
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(candidate.by_role).map(([role, usage]) => [role, usage.total_tokens]),
    ),
    { PLANNER: 10, EXECUTOR: 60, EVALUATOR: 20 },
  );
  assert.equal(candidate.by_role.EXECUTOR.attempts, 2);
  assert.equal(candidate.observed_tokens.cachedInputTokens, 12);
  assert.equal(candidate.observed_tokens.reasoningOutputTokens, 8);
  assert.deepEqual(
    candidate.attempt_records.map(({ status, retry }) => [status, retry]),
    [
      ["completed", 0],
      ["failed", 0],
      ["completed", 1],
      ["completed", 0],
    ],
  );
});

test("incomplete failed-call usage preserves a lower bound and blocks every contrast", () => {
  const { runs, build } = fixture();
  runs[1].attempts[0].usage = { inputTokens: 15 };
  const report = build();
  assert.equal(report.arms.previous_release.known_token_lower_bound, 140);
  assert.equal(report.arms.previous_release.total_tokens, null);
  assert.equal(report.arms.previous_release.tokens_per_accepted, null);
  assert.deepEqual(report.synthetic_ratios, noRatios);
});

test("missing attempts and absent no-call evidence are unknown", () => {
  const { runs, observations, outcomeReceipts, receipt, build } = fixture();
  runs[1].attempts.shift();
  runs[0].status = "unstarted";
  runs[0].attempts = [];
  observations[0].calls = [];
  outcomeReceipts[0].verified = false;
  const report = build();
  assert.equal(report.arms.previous_release.total_tokens, null);
  assert.deepEqual(report.arms.minimal_agent, {
    assigned: 1,
    accepted: 0,
    acceptance_rate: 0,
    known_token_lower_bound: 0,
    total_tokens: null,
    tokens_per_accepted: null,
    process_bytes: null,
  });
  assert.deepEqual(report.synthetic_ratios, noRatios);
  observations[0].no_calls = true;
  outcomeReceipts[0] = receipt(0, {
    verified: runs[0].status === "completed",
    outcome_digest: outcome,
  });
  const confirmed = build();
  assert.equal(confirmed.arms.minimal_agent.total_tokens, 0);
  assert.equal(confirmed.arms.minimal_agent.tokens_per_accepted, null);
});

test("zero denominator yields null and process bytes do not affect cost", () => {
  const { runs, observations, outcomeReceipts, receipt, build } = fixture();
  runs[0].attempts = [];
  observations[0].calls = [];
  observations[0].no_calls = true;
  outcomeReceipts[0] = receipt(0, {
    verified: runs[0].status === "completed",
    outcome_digest: outcome,
  });
  const report = build();
  assert.deepEqual(report.synthetic_ratios, { ...noRatios, candidate_to_previous: 0.6 });
  runs[2].attempts[0].process_bytes += 900;
  const changed = build();
  assert.equal(changed.arms.candidate.process_bytes - report.arms.candidate.process_bytes, 900);
  assert.equal(changed.arms.candidate.total_tokens, report.arms.candidate.total_tokens);
  assert.deepEqual(changed.synthetic_ratios, report.synthetic_ratios);
});

test("failed, blocked and unstarted assignments remain in the acceptance denominator", () => {
  const { runs, build } = fixture();
  for (const status of ["failed", "blocked", "unstarted"]) {
    runs[2].status = status;
    const report = build();
    assert.equal(report.assignments[2].status, status);
    assert.equal(report.arms.candidate.assigned, 1);
    assert.equal(report.arms.candidate.accepted, 0);
    assert.equal(report.arms.candidate.tokens_per_accepted, null);
    assert.deepEqual(report.synthetic_ratios, noRatios);
  }
});

test("rejects ambiguous identities, malformed subsets and aggregate overflow", () => {
  for (const [mutate, error] of [
    [(_rows, roster) => roster.push(roster[0]), /Duplicate assignment/u],
    [(_rows, roster) => roster.push({ ...roster[0], id: "another" }), /Duplicate pair arm/u],
    [
      (rows) => {
        rows[2].attempts[0].id = rows[0].attempts[0].id;
      },
      /Duplicate attempt/u,
    ],
    [
      (rows) => {
        rows[0].attempts[0].usage.cachedInputTokens = 117;
      },
      /Assertion|token/u,
    ],
    [
      (rows) => {
        rows[0].attempts[0].usage.reasoningOutputTokens = 5;
      },
      /Assertion|token/u,
    ],
    [
      (rows) => {
        rows[1].attempts[0].usage.totalTokens = Number.MAX_SAFE_INTEGER;
      },
      /Accounting overflow/u,
    ],
  ]) {
    const { runs, schedule, build } = fixture();
    mutate(runs, schedule);
    assert.throws(() => build(), error);
  }
});

test("only matched configurations and independently accepted outcomes can compare", () => {
  for (const [mutate, verdict] of [
    [(_rows, _receipts, roster) => roster.pop(), "missing_arm"],
    [
      (_rows, _receipts, roster) => {
        roster[2].configuration.endpoint = "other";
      },
      "configuration_mismatch",
    ],
    [
      (rows) => {
        rows[2].attempts[3].configuration.model = "other";
      },
      "equivalent",
    ],
    [
      (_rows, receipts) => {
        receipts[2].assignment_id = "unrelated";
      },
      "outcome_not_accepted",
    ],
    [
      (_rows, receipts) => {
        receipts[2].verifier_digest = outcome;
      },
      "outcome_not_accepted",
    ],
    [
      (_rows, receipts) => {
        receipts[2].outcome_digest = verifier;
      },
      "outcome_mismatch",
    ],
  ]) {
    const { runs, schedule, outcomeReceipts, build } = fixture();
    mutate(runs, outcomeReceipts, schedule);
    const report = build();
    assert.equal(report.paired_outcomes[0].verdict, verdict);
    assert.deepEqual(report.synthetic_ratios, noRatios);
  }
});

test("the schedule retains an entire missing group in all arm denominators", () => {
  const { schedule, observations, runs, outcomeReceipts } = fixture();
  const missing = fixture("task-2");
  const report = buildSyntheticReleaseUsageReport({
    schedule: [...schedule, ...missing.schedule],
    observations,
    runs,
    outcomeReceipts,
  });
  assert.equal(report.assignments.length, 6);
  assert.deepEqual(
    report.assignments.slice(3).map((row) => row.status),
    ["unobserved", "unobserved", "unobserved"],
  );
  assert.deepEqual(
    Object.values(report.arms).map((arm) => arm.acceptance_rate),
    [0.5, 0.5, 0.5],
  );
  assert.deepEqual(
    Object.values(report.arms).map((arm) => arm.total_tokens),
    [null, null, null],
  );
  assert.deepEqual(report.synthetic_ratios, noRatios);
});

test("a fresh outcome receipt cannot hide omitted or substituted calls from the observer", () => {
  const { runs, outcomeReceipts, receipt, build } = fixture();
  const [failed] = runs[1].attempts.splice(0, 1);
  outcomeReceipts[1] = { ...receipt(1), attempt_ids: runs[1].attempts.map(({ id }) => id) };
  const report = build();
  assert.equal(report.arms.previous_release.known_token_lower_bound, 125);
  assert.equal(report.arms.previous_release.total_tokens, null);
  assert.equal(report.arms.previous_release.process_bytes, null);
  assert.deepEqual(report.synthetic_ratios, noRatios);

  runs[1].attempts.unshift({ ...failed, retry: 5 });
  assert.equal(build().arms.previous_release.process_bytes, null);
});

test("reassigned and unregistered calls remain diagnostic and cannot inflate attributed usage", () => {
  for (const change of [{ assignment_id: "other-assignment" }, { id: "unregistered-call" }]) {
    const { runs, build } = fixture();
    Object.assign(runs[1].attempts[0], change);
    const report = build();
    const previous = report.assignments[1];
    assert.equal(previous.quality_verdict, "accepted");
    assert.equal(previous.comparison_eligible, false);
    assert.equal(report.paired_outcomes[0].verdict, "equivalent");
    assert.equal(previous.attempt_records.length, 2);
    assert.equal(previous.attempt_records[0].attributed, false);
    assert.equal(previous.attempt_records[0].usage.totalTokens, 25);
    assert.equal(previous.attempt_records[1].attributed, true);
    assert.equal(previous.known_token_lower_bound, 125);
    assert.equal(previous.observed_tokens.totalTokens, 125);
    assert.equal(previous.observed_tokens.cachedInputTokens, 3);
    assert.equal(previous.by_role.EXECUTOR.attempts, 1);
    assert.equal(previous.by_role.EXECUTOR.known_token_lower_bound, 125);
    assert.equal(report.arms.previous_release.known_token_lower_bound, 125);
    assert.equal(report.arms.previous_release.total_tokens, null);
    assert.equal(report.arms.previous_release.process_bytes, null);
    assert.deepEqual(report.synthetic_ratios, noRatios);
  }
});

test("oracle receipts bind the exact run, result and implementation episode", () => {
  for (const field of ["run_id", "result_digest", "implementation_episode_id"]) {
    const { runs, observations, build } = fixture();
    const run = runs[2];
    run[field] = field === "result_digest" ? digest("other artifact") : "other";
    if (field === "run_id") {
      observations[2].run_id = run.run_id;
      for (const call of [...run.attempts, ...observations[2].calls]) call.run_id = run.run_id;
    }
    const report = build();
    assert.equal(report.assignments[2].total_tokens, 90);
    assert.equal(report.assignments[2].accepted, false, field);
    assert.deepEqual(report.synthetic_ratios, noRatios);
  }

  const { runs, outcomeReceipts, receipt, build } = fixture();
  runs[2].implementation_episode_id = "planner";
  outcomeReceipts[2] = receipt(2);
  assert.equal(build().assignments[2].accepted, false);
  runs[2].implementation_episode_id = "execute";
  outcomeReceipts[2] = { ...outcomeReceipts[1], assignment_id: runs[2].assignment_id };
  assert.deepEqual(build().synthetic_ratios, noRatios);
});

test("token totals, subset observations and process bytes have separate completeness", () => {
  const { runs, build } = fixture();
  runs[1].attempts[0].usage = { totalTokens: 25 };
  let report = build();
  assert.equal(report.assignments[1].observed_tokens.cachedInputTokens, null);
  assert.equal(report.assignments[1].observed_tokens.reasoningOutputTokens, null);
  assert.equal(report.arms.previous_release.total_tokens, 150);
  assert.deepEqual(report.synthetic_ratios, expectedRatios);

  runs[1].attempts[0].usage = { inputTokens: 15 };
  report = build();
  assert.equal(report.arms.previous_release.process_bytes, 21);
  assert.deepEqual(report.synthetic_ratios, noRatios);

  runs[1].attempts[0].usage = { totalTokens: 25 };
  delete runs[1].attempts[0].process_bytes;
  report = build();
  assert.equal(report.arms.previous_release.process_bytes, null);
  assert.deepEqual(report.synthetic_ratios, expectedRatios);
});

test("M01 accepts either Git status column and rejects PLANNER-only", (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "paired-release-usage-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const env = {
    PATH: process.env.PATH,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    AGENTPLANE_PAIRED_VERIFIER_DIGEST: verifier,
  };
  const git = (...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" });
  git("init", "--quiet", "--template=");
  mkdirSync(path.join(cwd, "work"));
  const file = path.join(cwd, "work/result.txt");
  writeFileSync(file, "BASELINE\n");
  git("add", "work/result.txt");
  const commit = () =>
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "-qm",
      "fixture",
    );
  commit();
  const oracle = () =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [fileURLToPath(new URL("paired-m01-oracle.mjs", import.meta.url))],
        { cwd, env, encoding: "utf8" },
      ),
    );
  assert.equal(oracle().verified, false);
  writeFileSync(file, "VERIFIED\n");
  assert.match(git("status", "--porcelain=v1"), /^ M work\/result\.txt$/mu);
  const unstaged = oracle();
  assert.equal(unstaged.verified, true);
  git("add", "work/result.txt");
  assert.match(git("status", "--porcelain=v1"), /^M {2}work\/result\.txt$/mu);
  const staged = oracle();
  assert.equal(staged.verified, true);
  assert.equal(staged.outcome_digest, unstaged.outcome_digest);
  writeFileSync(path.join(cwd, "extra.txt"), "extra");
  assert.equal(oracle().verified, false);
  rmSync(path.join(cwd, "extra.txt"));

  const { runs, observations, outcomeReceipts, receipt, build } = fixture();
  runs[2].attempts = runs[2].attempts.slice(0, 1);
  observations[2].calls = observations[2].calls.slice(0, 1);
  for (const [index, run] of runs.entries()) {
    run.result_digest = digest(readFileSync(file, "utf8"));
    outcomeReceipts[index] = receipt(index, oracle());
  }
  commit();
  assert.equal(oracle().verified, false);
  const report = build();
  assert.equal(report.assignments[2].quality_verdict, "accepted");
  assert.equal(report.assignments[2].comparison_eligible, false);
  assert.equal(report.assignments[2].accepted, false);
  assert.equal(report.paired_outcomes[0].verdict, "outcome_not_accepted");
  assert.deepEqual(report.synthetic_ratios, noRatios);
});
