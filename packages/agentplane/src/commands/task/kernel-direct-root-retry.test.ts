import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { defaultConfig } from "@agentplaneorg/core/config";
import { taskKernel as k } from "@agentplaneorg/core/tasks";
import {
  captureStdIO,
  commitAll,
  configureGitUser,
  installRunCliIntegrationHarness,
  mkGitRepoRootWithBranch,
  writeConfig,
} from "@agentplane/testkit";
import { runCli } from "../../cli/run-cli.js";
import { runJson } from "../../cli/task-create-planner-intent.testkit.js";
import { ensureRuntimeGitignore } from "../../runtime/shared/runtime-gitignore.js";

installRunCliIntegrationHarness();

it("freezes one direct checkout-root commit after separating foreign staging", async () => {
  const root = await mkGitRepoRootWithBranch("main");
  await configureGitUser(root);
  const config = defaultConfig();
  config.workflow_mode = "direct";
  config.agents.approvals.require_plan = false;
  await writeConfig(root, config);
  await ensureRuntimeGitignore({ gitRoot: root });
  await writeFile(path.join(root, "foreign.md"), "preserve\n");
  await commitAll(root, "seed");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trimEnd();
  const base = git("rev-parse", "HEAD");
  git("rm", "foreign.md");
  const created = await runJson(root, [
    "task",
    "create",
    "Write source",
    "--route",
    "direct",
    "--task-kind",
    "code",
    "--mutation-scope",
    "code",
    "--scope-root",
    ".",
    "--repository-effect",
    "source_code",
    "--capability",
    "repository_write",
    "--json",
  ]);
  const advance = ["task", "advance", String(created.task_id), "--agent-json"];
  async function result(packet: Record<string, unknown>, fields: Record<string, unknown>) {
    const exchange = packet.exchange as { directory: string; result_path: string };
    const order = JSON.parse(
      await readFile(path.join(exchange.directory, "work-order.json"), "utf8"),
    ) as { work_order_id: string };
    await writeFile(
      exchange.result_path,
      JSON.stringify({
        work_order_id: order.work_order_id,
        status: "completed",
        summary: "Write source",
        findings: [],
        uncertainty: [],
        ...fields,
      }),
    );
    return { directory: exchange.directory, args: [...advance, "--result", exchange.result_path] };
  }
  const planning = await result(await runJson(root, advance), {
    canonical_plan: {
      work_items: [
        {
          id: "write",
          depends_on: [],
          required_inputs: [],
          expected_outputs: ["report"],
          optional: false,
          execution_requirements: {
            scope_roots: ["."],
            repository_effects: ["source_code"],
            external_effects: [],
            capabilities: ["repository_write"],
            resources: [],
          },
          contract: {
            role: "EXECUTOR",
            objective: "Write source",
            acceptance_criteria: ["Source exists"],
            verification_commands: ["node --version"],
          },
        },
      ],
    },
  });
  const io = captureStdIO();
  try {
    expect(await runCli([...planning.args, "--root", root])).toBe(3);
    expect(io.stderr).toContain("foreign.md");
  } finally {
    io.restore();
  }
  expect(git("diff", "--cached", "--name-only")).toBe("foreign.md");
  git("restore", "--staged", "foreign.md");
  const packet = await runJson(root, advance);
  expect(packet.authority).toMatchObject({ role: "EXECUTOR" });
  await writeFile(path.join(root, "source.ts"), "export const value = 1;\n");
  const implementation = await result(packet, {
    canonical_outputs: [{ id: "report", kind: "report", digest: k.kernelDigest("Source exists") }],
  });
  const review = await runJson(root, implementation.args);
  expect(review.authority).toMatchObject({ role: "EVALUATOR" });
  const head = git("rev-parse", "HEAD");
  expect(git("rev-list", "--count", base + "..HEAD")).toBe("1");
  expect(git("status", "--short", "--", "foreign.md")).toBe(" D foreign.md");
  const evidence = await readFile(
    path.join(implementation.directory, "repository-evidence.json"),
    "utf8",
  );
  expect(JSON.parse(evidence)).toMatchObject({
    implementation_commit: head,
    evaluator_target: head,
    changed_paths: ["source.ts"],
  });
}, 120_000);
