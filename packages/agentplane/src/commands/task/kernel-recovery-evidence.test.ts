import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { taskKernel as k } from "@agentplaneorg/core/tasks";
import { makeKernelRecord, type KernelRecord } from "../../adapters/task-backend/kernel-record.js";
import {
  approveReplan,
  bindingFor,
  claimAndBegin,
  fixtureRoot,
  mockRuntime,
  repo,
  readJSON,
  unchangedHistoryFixture,
  writeJSON,
} from "./kernel-recovery-evidence.testkit.js";
import { buildAgentWorkOrderV2ValidFixture } from "../../../../core/src/runner/agent-work-order-fixtures.js";
import {
  aggregate,
  authority,
  input,
  runtime,
  transitionCommand,
} from "../../../../core/src/tasks/task-kernel/kernel.test-fixtures.js";
import { cmdWorkItemResume } from "./kernel-work-item-resume.js";
import { withKernelReworkEvidence } from "./kernel-exchange.js";
import { captureKernelSemanticStop } from "./kernel-recovery-evidence.js";

const hash = k.kernelDigest;
const contractDigest = hash("contract");
const unrelatedFields = [
  "task_id",
  "repository_identity",
  "plan_digest",
  "plan_revision",
  "contract_digest",
  "work_item_id",
] as const;

function expectInputs(
  order: Awaited<ReturnType<typeof withKernelReworkEvidence>>,
  paths: string[],
) {
  expect(order.required_inputs.slice(-2).map((entry) => entry.path)).toEqual(paths);
  expect(order.required_inputs.slice(-2).every((entry) => entry.required)).toBe(true);
}

function reworkArtifacts(
  kernelRoot: string,
  record: KernelRecord,
  binding: ReturnType<typeof bindingFor>,
  id: k.Sha256Digest,
) {
  const order = buildAgentWorkOrderV2ValidFixture();
  const taskId = record.aggregate.id;
  order.task = {
    ...order.task,
    id: taskId,
    revision: record.aggregate.revision,
    work_item_id: "kernel",
  };
  const { digest: _digest, ...contents } = order.state_fingerprint;
  const updated = { ...contents, task_id: taskId, task_revision: record.aggregate.revision };
  order.state_fingerprint = { ...updated, digest: hash(updated) };
  order.canonical_binding = {
    ...binding,
    plan_digest: record.aggregate.current_plan!.digest,
    plan_revision: record.aggregate.current_plan!.revision,
    attempt: 2,
    claim_id: "claim-2",
  };
  order.work_order_id = id;
  const directory = path.join(kernelRoot, "exchanges", taskId, id.slice(7));
  const receiptId = Object.keys(record.aggregate.mutation_receipts).find((id) =>
    id.startsWith("work-item-resume:"),
  )!;
  const receiptName = receiptId.slice("work-item-resume:sha256:".length) + ".json";
  const receiptPath = path.join(kernelRoot, "recoveries", taskId, receiptName);
  return { record, order, directory, receiptPath, receiptId };
}
function operatorFixture(
  root: string,
  kernelRoot: string,
  initial: KernelRecord,
  binding: ReturnType<typeof bindingFor>,
  native = false,
) {
  const state = { record: initial };
  const opts = {
    taskId: state.record.aggregate.id,
    workItemId: "kernel",
    stateDigest: state.record.digest,
    by: "USER",
    note: native
      ? "Approved parser repair now supports the original check."
      : "Installed and verified actionlint.",
  };
  const apply = mockRuntime(root, state);
  const recover = async () => {
    await cmdWorkItemResume({} as never, opts);
    state.record = claimAndBegin(state.record, native ? "new-" : "");
    return reworkArtifacts(
      kernelRoot,
      state.record,
      binding,
      hash(native ? "new-native-order" : "new-work-order"),
    );
  };
  return { record: initial, opts, apply, recover };
}
function fixtureState(status: Parameters<typeof runtime>[0], claim = "claim-1") {
  const item = { ...runtime(status), claim_id: claim };
  item.definition = { ...item.definition, contract_digest: contractDigest };
  return {
    item,
    initial: aggregate({
      work_items: { kernel: item },
      current_plan: { ...aggregate().current_plan!, work_items: [item.definition] },
    }),
  };
}
async function fixture(nativeStop = false, replan = false) {
  const { root, kernelRoot } = await fixtureRoot("kernel-recovery-");
  const seed = fixtureState("EXECUTING", replan ? hash("claim-1") : "claim-1");
  const item = seed.item;
  let initial = seed.initial;
  if (replan) {
    const current_plan = {
      ...initial.current_plan!,
      digest: hash({ revision: 1, work_items: [item.definition] }),
    };
    const parent = { ...authority, plan_digest: current_plan.digest, repository_identity: repo };
    initial = {
      ...initial,
      current_plan,
      authority_lineage: [
        {
          authority: { ...parent, digest: k.authorityDigest(parent) },
          approval_mode: "manual_operator",
          observation: null,
        },
      ],
    };
  }
  const oldId = hash("previous-work-order");
  const stopId = `semantic-stop:${oldId}`;
  const stopInput = {
    ...input(initial, { ...transitionCommand(initial, "block"), claim_id: item.claim_id }, stopId),
    authority: initial.authority_lineage?.at(-1)?.authority ?? authority,
  };
  const binding = bindingFor(
    initial,
    "kernel",
    repo,
    stopInput.repository_fingerprint,
    authority.digest,
  );
  const oldDirectory = path.join(kernelRoot, "exchanges", initial.id, oldId.slice(7));
  await mkdir(oldDirectory, { recursive: true });
  const resultPath = path.join(oldDirectory, "received-result.json");
  await writeJSON(resultPath, {
    schema_version: 2,
    kind: "agent_semantic_result",
    work_order_id: oldId,
    status: "blocked",
    summary: "Required actionlint executable is missing.",
    findings: [],
    uncertainty: [],
    blocker: { summary: "Install actionlint." },
    canonical_binding: binding,
  });
  const savedInput = nativeStop
    ? {
        ...stopInput,
        command: {
          ...stopInput.command,
          semantic_result_digest: hash(await readJSON(resultPath)),
        },
      }
    : stopInput;
  const stopped = k.reduceTaskCommand(savedInput);
  if (stopped.kind !== "accepted") throw new Error("fixture stop failed");
  let record = makeKernelRecord(repo, stopped.aggregate, stopped.events);
  const { aggregate: _state, ...saved } = savedInput;
  await writeJSON(path.join(oldDirectory, "semantic-stop-command.json"), saved);
  if (replan) record = approveReplan(record, await readJSON(resultPath), oldId);
  const recovery = operatorFixture(root, kernelRoot, record, binding);
  return { ...(await recovery.recover()), resultPath };
}

describe("target-preserving approved Plan recovery", () => {
  it.each(["approved", "intermediate", "final"])(
    "selects the authentic target with %s plan history",
    async (kind) => {
      const f = await unchangedHistoryFixture(kind !== "approved", kind === "final");
      expect(f.record.aggregate.work_items.other).toMatchObject(
        kind === "final" ? { state: "READY", attempt: 0 } : { state: "EXECUTING", attempt: 2 },
      );
      expect(f.record.aggregate.work_items.kernel).toMatchObject({ state: "BLOCKED", attempt: 1 });
      expect(await captureKernelSemanticStop(f.kernelRoot, f.record, "kernel")).toEqual({
        work_order_id: f.target.orderId,
        result_digest: hash(f.target.result),
        result_authentication: "native_stop_receipt",
      });
    },
  );
  it.each(
    [false, true].flatMap((final) =>
      ["definition", "missing", "forged", "duplicate", "cross-plan", "history"].map((kind) => ({
        final,
        kind,
      })),
    ),
  )("rejects $kind amendment evidence (final=$final)", async ({ final, kind }) => {
    const f = await unchangedHistoryFixture(true, final);
    const amended = final ? f.record.aggregate.current_plan! : f.record.aggregate.plan_history[1]!;
    const event = f.record.events.find((entry) => entry.kind === "plan_amended")!;
    const edits: Record<string, () => unknown> = {
      missing: () => (f.record.events = f.record.events.filter((entry) => entry !== event)),
      duplicate: () => f.record.events.push(event),
      "cross-plan": () => (amended.approval_evidence_digest = hash("another plan")),
      forged: () =>
        (f.record.aggregate.mutation_receipts[event.mutation_id]!.command_digest = hash("forged")),
    };
    if (kind === "definition") {
      amended.work_items[0]!.expected_outputs = ["changed target"];
      amended.digest = hash({ revision: amended.revision, work_items: amended.work_items });
    } else if (kind === "history") f.record.aggregate.plan_history.splice(final ? 0 : 1, 1);
    else edits[kind]!();
    await expect(captureKernelSemanticStop(f.kernelRoot, f.record, "kernel")).rejects.toThrow();
  });
  const historyCases: [
    string,
    (state: k.TaskAggregate, record: KernelRecord, approvals: KernelRecord["events"]) => unknown,
  ][] = [
    ["initial", (_s, r, a) => (r.events = r.events.filter((e) => e !== a[0]!))],
    ["current", (_s, r, a) => (r.events = r.events.filter((e) => e !== a.at(-1)!))],
    ["duplicate", (_s, r, a) => r.events.push(a[0]!)],
    ["receipt", (s, _r, a) => (s.mutation_receipts[a[0]!.mutation_id]!.event_digests = [])],
    ["authority", (s) => (s.authority_lineage![0]!.authority.digest = hash("tampered"))],
    ["definition", (s) => (s.plan_history[0]!.work_items[0]!.expected_outputs = ["changed"])],
    [
      "missing-target",
      (s) => (s.plan_history[0]!.work_items = [s.plan_history[0]!.work_items[1]!]),
    ],
    ["claim", (s) => (s.work_items.kernel!.claim_id = hash("stale"))],
    ["attempt", (s) => s.work_items.kernel!.attempt++],
  ];
  it.each(historyCases)("rejects invalid %s target history", async (_kind, change) => {
    const f = await unchangedHistoryFixture();
    change(
      f.record.aggregate,
      f.record,
      f.record.events.filter((event) => event.kind === "plan_approved"),
    );
    await expect(captureKernelSemanticStop(f.kernelRoot, f.record, "kernel")).rejects.toThrow();
  });
  it.each(["target-result", "target-command", "unrelated-command"])(
    "rejects tampered %s before recovery",
    async (kind) => {
      const f = await unchangedHistoryFixture();
      if (kind === "target-result") {
        await writeJSON(f.target.resultPath, {
          ...f.target.result,
          summary: "Changed retained result.",
        });
      } else {
        const file = kind === "target-command" ? f.target.commandPath : f.unrelated.commandPath;
        const saved = await readJSON<{ command: k.TaskCommand }>(file);
        await writeJSON(file, { command: { ...saved.command, expected_task_revision: 999 } });
      }
      await expect(captureKernelSemanticStop(f.kernelRoot, f.record, "kernel")).rejects.toThrow();
    },
  );
});
describe("semantic stop recovery evidence", () => {
  it("recovers an authenticated old stop after genuine USER scope approval and approved replan", async () => {
    const f = await fixture(true, true);
    const stopped = await readJSON<{
      canonical_binding: { plan_digest: string; plan_revision: number };
    }>(f.resultPath);
    expect(f.order.canonical_binding!.plan_digest).not.toBe(stopped.canonical_binding.plan_digest);
    expect(f.order.canonical_binding!.plan_revision).toBe(
      stopped.canonical_binding.plan_revision + 1,
    );
    const order = await withKernelReworkEvidence(f.order, f.directory, f.record);
    expectInputs(order, [f.resultPath, f.receiptPath]);
  });
  it.each(["plan_digest", "plan_revision", "stale_plan"] as const)(
    "rejects incoming %s before reading recovery evidence",
    async (mismatch) => {
      const f = await fixture(true, true);
      const stopped = await readJSON<{
        canonical_binding: { plan_digest: string; plan_revision: number };
      }>(f.resultPath);
      const binding = f.order.canonical_binding!;
      f.order.canonical_binding = {
        ...binding,
        ...(mismatch === "plan_digest"
          ? { plan_digest: hash("unrelated") }
          : mismatch === "plan_revision"
            ? { plan_revision: binding.plan_revision + 1 }
            : {
                plan_digest: stopped.canonical_binding.plan_digest,
                plan_revision: stopped.canonical_binding.plan_revision,
              }),
      };
      await rm(f.receiptPath);
      await expect(withKernelReworkEvidence(f.order, f.directory, f.record)).rejects.toThrow(
        "Incoming recovery WorkOrder does not bind the current Plan",
      );
    },
  );
  it.each([false, true])(
    "issues a schema-valid new WorkOrder after blocked result and real operator recovery (native=%s)",
    async (nativeStop) => {
      const f = await fixture(nativeStop);
      const receipt = await readJSON<{
        semantic_stop: { result_authentication: string };
      }>(f.receiptPath);
      expect(receipt.semantic_stop.result_authentication).toBe(
        nativeStop ? "native_stop_receipt" : "legacy_current_retained_content",
      );
      const order = await withKernelReworkEvidence(f.order, f.directory, f.record);
      expect(order.canonical_binding).toMatchObject({
        phase: "implementation",
        attempt: 2,
        claim_id: "claim-2",
      });
      expectInputs(order, [f.resultPath, f.receiptPath]);
      expect(f.record.aggregate.work_items.kernel).toMatchObject({
        state: "EXECUTING",
        validation: null,
        result_digest: null,
      });
    },
  );
  it.each([undefined, "native_stop_receipt", "invalid"] as const)(
    "validates recovery authentication metadata %s against retained evidence",
    async (authentication) => {
      const f = await fixture();
      const receipt = await readJSON<{
        semantic_stop: { result_authentication?: string };
      }>(f.receiptPath);
      expect(receipt.semantic_stop.result_authentication).toBe("legacy_current_retained_content");
      if (authentication === undefined) delete receipt.semantic_stop.result_authentication;
      else receipt.semantic_stop.result_authentication = authentication;
      // Rebind the fixture receipt so the schema/authentication guard, not a stale hash, is tested.
      const digest = hash(receipt);
      const id = `work-item-resume:${digest}`;
      f.record.aggregate.mutation_receipts[id] = f.record.aggregate.mutation_receipts[f.receiptId]!;
      delete f.record.aggregate.mutation_receipts[f.receiptId];
      await writeJSON(path.join(path.dirname(f.receiptPath), `${digest.slice(7)}.json`), receipt);
      const result = withKernelReworkEvidence(f.order, f.directory, f.record);
      if (authentication === undefined) {
        const order = await result;
        expect(order.required_inputs.slice(-2).every((entry) => entry.required)).toBe(true);
      } else {
        await expect(result).rejects.toThrow(
          authentication === "invalid"
            ? "Invalid operator recovery evidence"
            : "Operator recovery does not bind the preceding semantic attempt",
        );
      }
    },
  );
  it("rejects unrecorded operator recovery", async () => {
    const f = await fixture();
    delete f.record.aggregate.mutation_receipts[f.receiptId];
    await expect(withKernelReworkEvidence(f.order, f.directory, f.record)).rejects.toThrow(
      "retained review",
    );
  });
  it.each(
    ["missing", "tampered"].flatMap((operation) =>
      ["receipt", "result"].map((which) => ({ operation, which })),
    ),
  )("rejects $operation $which evidence", async ({ operation, which }) => {
    const f = await fixture();
    const file = which === "receipt" ? f.receiptPath : f.resultPath;
    if (operation === "missing") await rm(file);
    else {
      const value = await readJSON(file);
      if (which === "receipt") value.note = "Changed operator resolution.";
      else value.summary = "Changed stop reason.";
      await writeJSON(file, value);
    }
    await expect(withKernelReworkEvidence(f.order, f.directory, f.record)).rejects.toThrow();
  });
  it.each(unrelatedFields)("rejects an unrelated %s binding", async (field) => {
    const f = await fixture();
    f.order.canonical_binding = {
      ...f.order.canonical_binding!,
      [field]: field === "plan_revision" ? 99 : hash("different"),
    };
    await expect(withKernelReworkEvidence(f.order, f.directory, f.record)).rejects.toThrow();
  });
  it("rejects recovery from an older attempt", async () => {
    const f = await fixture();
    f.order.canonical_binding = { ...f.order.canonical_binding!, attempt: 3, claim_id: "claim-3" };
    await expect(withKernelReworkEvidence(f.order, f.directory, f.record)).rejects.toThrow(
      "retained review",
    );
  });
});
