import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { taskKernel as k } from "@agentplaneorg/core/tasks";
import {
  aggregate,
  amendmentCommand,
  authority,
  effect,
  input,
  runtime,
  transitionCommand,
} from "../../../../core/src/tasks/task-kernel/kernel.test-fixtures.js";
import { makeKernelRecord } from "../../adapters/task-backend/kernel-record.js";
import {
  claimAndBegin,
  fixtureRoot,
  mockRuntime,
  narrowingFixture,
  readJSON,
  writeJSON,
} from "./kernel-recovery-evidence.testkit.js";
import { fixtureDefinitions, nativeOrder, write } from "./kernel-rework-lineage.testkit.js";
import { issueKernelExchange, withKernelReworkEvidence } from "./kernel-exchange.js";
import { captureKernelSemanticStop } from "./kernel-recovery-evidence.js";
import { cmdWorkItemResume } from "./kernel-work-item-resume.js";
import type * as RepositoryCoordinator from "./kernel-repository-coordinator.js";

vi.mock("./kernel-repository-coordinator.js", async (original) => ({
  ...(await original<typeof RepositoryCoordinator>()),
  captureKernelRepositoryBaseline: vi.fn(() => Promise.resolve({ fixture: "unchanged baseline" })),
}));

const hash = k.kernelDigest;

async function policyNarrowingFixture() {
  const { root, kernelRoot } = await fixtureRoot("kernel-policy-narrowing-");
  const {
    contract,
    previous,
    documents: { intent },
  } = fixtureDefinitions();
  const documents = { intent, contracts: { [hash(contract)]: contract } };
  const work_items = [previous];
  const plan: k.PlanRecord = {
    revision: 1,
    digest: hash({ revision: 1, work_items }),
    work_items,
    state: "PROPOSED",
    approval_actor_id: null,
    approval_evidence_digest: null,
  };
  const controller = {
    id: "agentplane:kernel-controller",
    kind: "SYSTEM",
    transport: "host",
    capabilities: ["authority.observe"],
  } as const;
  const user = {
    id: "USER",
    kind: "USER",
    transport: "manual",
    capabilities: ["repository_write"],
  } as const;
  const parent: k.ExecutionAuthority = {
    ...authority,
    ...previous.execution_requirements,
    plan_digest: plan.digest,
    provenance: {
      kind: "SYSTEM",
      actor_id: controller.id,
      evidence_digest: hash("repository policy approval"),
      parent_authority_digest: null,
    },
  };
  parent.digest = k.authorityDigest(parent);
  const state = {
    record: makeKernelRecord(
      parent.repository_identity,
      aggregate({
        state: "AWAITING_PLAN_APPROVAL",
        current_plan: plan,
        authority_lineage: [],
        intent_digest: hash(documents.intent),
        work_items: { kernel: { ...runtime("EXECUTING"), definition: previous } },
      }),
      [],
      documents,
    ),
  };
  function apply(command: k.TaskCommand, mutation: string, actor: k.KernelInput["actor"]) {
    const record = state.record;
    const reduced = k.reduceTaskCommand({
      ...input(record.aggregate, command, mutation),
      authority: parent,
      actor,
    });
    if (reduced.kind !== "accepted") throw new Error(JSON.stringify(reduced));
    state.record = makeKernelRecord(
      record.repository_identity,
      reduced.aggregate,
      [...record.events, ...reduced.events],
      documents,
    );
  }
  const head = () => state.record.aggregate;
  const base = () => ({
    task_id: head().id,
    expected_task_revision: head().revision,
    expected_state_fingerprint: parent.repository_fingerprint,
  });
  function delegated(from: k.ExecutionAuthority) {
    const delegated = {
      ...from,
      ...head().work_items.kernel!.definition.execution_requirements,
      work_item_id: "kernel",
      provenance: {
        ...from.provenance,
        kind: "DELEGATED" as const,
        actor_id: controller.id,
        parent_authority_digest: from.digest,
      },
    };
    return { ...delegated, digest: k.authorityDigest(delegated) };
  }
  apply(
    {
      ...base(),
      kind: "approve_plan",
      plan_digest: plan.digest,
      plan_revision: plan.revision,
      approval_evidence_digest: parent.provenance.evidence_digest,
      authority_mode: "repository_policy",
    },
    "policy-approval",
    controller,
  );
  const prior = await nativeOrder(state.record, delegated(parent));
  const result = {
    schema_version: 2,
    kind: "agent_semantic_result",
    work_order_id: prior.work_order_id,
    status: "blocked",
    summary: "Await the owner decision.",
    findings: [],
    uncertainty: [],
    blocker: { summary: "Scope narrowing requires an owner decision." },
    canonical_binding: prior.canonical_binding,
  };
  const exchanges = path.join(kernelRoot, "exchanges", head().id);
  const priorDirectory = path.join(exchanges, prior.work_order_id.slice(7));
  const stop = {
    ...transitionCommand(head(), "block"),
    claim_id: head().work_items.kernel!.claim_id,
    semantic_result_digest: hash(result),
  };
  await write(priorDirectory, "work-order.json", prior);
  await write(priorDirectory, "received-result.json", result);
  await write(priorDirectory, "semantic-stop-command.json", { command: stop });
  apply(stop, `semantic-stop:${prior.work_order_id}`, user);
  mockRuntime(root, state);
  await cmdWorkItemResume({} as never, {
    taskId: head().id,
    workItemId: "kernel",
    stateDigest: state.record.digest,
    by: "USER",
    note: "Resolved within the narrower root.",
  });
  const amended = amendmentCommand(head(), [
    {
      ...previous,
      execution_requirements: { ...previous.execution_requirements, scope_roots: ["src/index.ts"] },
    },
  ]);
  apply({ ...amended, work_contracts: documents.contracts }, "policy-narrow", user);
  const successor: k.ExecutionAuthority = {
    ...parent,
    plan_revision: amended.amended_plan.revision,
    plan_digest: amended.amended_plan.digest,
    provenance: { ...parent.provenance, parent_authority_digest: parent.digest },
  };
  successor.digest = k.authorityDigest(successor);
  apply(
    {
      ...base(),
      kind: "continue_authority",
      record: {
        approval_mode: null,
        authority: successor,
        observation: {
          kind: "plan_amendment",
          previous_fingerprint: parent.repository_fingerprint,
          changed_paths: [],
          added_scope_roots: [],
          evidence_digest: hash("root-only amendment"),
        },
      },
    },
    "policy-continue",
    controller,
  );
  const claim = hash("narrowed-policy-claim");
  state.record = claimAndBegin(state.record, "policy-", successor, {
    id: "kernel",
    claim,
    actor: user,
  });
  const order = await nativeOrder(state.record, delegated(successor));
  return {
    record: state.record,
    prior,
    result,
    root,
    order,
    claim,
    directory: path.join(exchanges, order.work_order_id.slice(7)),
  };
}

it("issues a stable narrower WorkOrder after repository-policy approval and USER recovery", async () => {
  const { record, prior, result, root, order, claim, directory } = await policyNarrowingFixture();
  const context = {
    resolvedProject: { gitRoot: root },
    config: { paths: { workflow_dir: ".agentplane/tasks" } },
  } as never;
  const before = structuredClone(record);
  const packet = await issueKernelExchange(context, order, "host", record);
  expect(packet.action.kind).toBe("agent_episode");
  const issued = await readJSON<typeof order>(path.join(directory, "work-order.json"));
  const resumeId = Object.keys(record.aggregate.mutation_receipts).find((id) =>
    id.startsWith("work-item-resume:"),
  )!;
  expect(issued.required_inputs).toMatchObject([
    { id: `semantic-stop:${prior.work_order_id}`, digest: hash(result), required: true },
    { id: resumeId, digest: resumeId.slice("work-item-resume:".length), required: true },
  ]);
  expect(issued.authority).toEqual(order.authority);
  expect(issued.canonical_binding).toMatchObject({ attempt: 2, claim_id: claim });
  expect(await issueKernelExchange(context, order, "host", record)).toEqual(packet);
  expect(record).toEqual(before);
});

it.each(["provenance", "actor", "mode", "evidence", "parent", "inherited actor"] as const)(
  "rejects narrowing with invalid repository-policy %s",
  async (kind) => {
    const { record, order, directory } = await policyNarrowingFixture();
    const root = record.aggregate.authority_lineage![0]!;
    if (kind === "provenance") root.authority.provenance.kind = "USER";
    if (kind === "actor") root.authority.provenance.actor_id = "other-controller";
    if (kind === "mode") root.approval_mode = "manual_operator";
    if (kind === "evidence") root.authority.provenance.evidence_digest = hash("other approval");
    if (kind === "parent")
      root.authority.provenance.parent_authority_digest = hash("other authority");
    if (kind === "inherited actor") record.aggregate.current_plan!.approval_actor_id = "USER";
    root.authority.digest = k.authorityDigest(root.authority);
    await expect(withKernelReworkEvidence(order, directory, record)).rejects.toThrow(
      "Operator recovery does not bind the preceding semantic attempt",
    );
  },
);

it("continues after native block, USER resume and scope-only narrowing", async () => {
  const { record, target, order, directory, kernelRoot } = await narrowingFixture();
  const next = await withKernelReworkEvidence(order, directory, record);
  const resumeId = Object.keys(record.aggregate.mutation_receipts).find((id) =>
    id.startsWith("work-item-resume:"),
  )!;
  const stopId = `semantic-stop:${target.orderId}`;
  expect(next.required_inputs.slice(order.required_inputs.length)).toMatchObject([
    { id: stopId, required: true, path: target.resultPath, digest: hash(target.result) },
    {
      id: resumeId,
      required: true,
      path: path.join(
        kernelRoot,
        "recoveries",
        record.aggregate.id,
        resumeId.slice("work-item-resume:sha256:".length) + ".json",
      ),
      digest: resumeId.slice("work-item-resume:".length),
    },
  ]);
  expect(next.authority).toEqual(order.authority);
});
it.each([
  "objective",
  "criteria",
  "prior roots",
  "wrong binding",
  "contract document",
  "current stop",
  "parent issuance",
])("rejects inconsistent delegated recovery: %s", async (kind) => {
  const { record, target, order, directory } = await narrowingFixture();
  const file = path.join(path.dirname(target.resultPath), "work-order.json");
  const prior = await readJSON<typeof order>(file);
  if (kind === "objective") prior.task.objective = "Different historical objective";
  if (kind === "criteria")
    prior.task.acceptance_criteria[0]!.description = "Different historical criterion";
  if (kind === "prior roots") prior.authority.writable_roots = [path.join(os.tmpdir(), "other")];
  const binding = prior.canonical_binding!;
  if (kind === "wrong binding" && binding.phase === "implementation")
    binding.contract_digest = hash("wrong");
  await writeJSON(file, prior);
  const item = record.aggregate.work_items.kernel!;
  if (kind === "contract document")
    record.documents!.contracts[item.definition.contract_digest!]!.objective = "Different contract";
  if (kind === "current stop") item.state = "BLOCKED";
  const issued =
    kind === "parent issuance"
      ? await nativeOrder(record, record.aggregate.authority_lineage!.at(-1)!.authority)
      : order;
  await expect(withKernelReworkEvidence(issued, directory, record)).rejects.toThrow(
    /Operator recovery/,
  );
});
it("requires fresh evidence if the resume is missing", async () => {
  const { record, order, directory } = await narrowingFixture();
  const receipts = record.aggregate.mutation_receipts;
  delete receipts[Object.keys(receipts).find((id) => id.startsWith("work-item-resume:"))!];
  await expect(withKernelReworkEvidence(order, directory, record)).rejects.toThrow(
    "Canonical rework requires retained review or failed-check evidence",
  );
});
it("keeps historical stops out of operator recovery", async () => {
  const { record, kernelRoot } = await narrowingFixture();
  await expect(captureKernelSemanticStop(kernelRoot, record, "kernel")).rejects.toThrow(
    "Recovery requires a retained semantic stop",
  );
});
it.each([
  "stop",
  "resume",
  "amendment",
  "authority",
  "claim",
  "result",
  "uncertain",
  "conflict",
  "roots",
  "contract",
  "network",
  "attempt",
])("rejects narrowing with invalid %s evidence", async (kind) => {
  const { record, target, order, directory } = await narrowingFixture();
  const aggregate = record.aggregate;
  const item = aggregate.work_items.kernel!;
  if (kind === "stop") await writeJSON(target.commandPath, { command: { action: "block" } });
  if (kind === "resume") record.events.splice(-5, 1);
  if (kind === "amendment") record.events.splice(-4, 1);
  if (kind === "authority") aggregate.authority_lineage = aggregate.authority_lineage!.slice(0, -1);
  if (kind === "claim") item.claim_id = hash("conflict");
  if (kind === "result") item.result_digest = hash("accepted");
  if (kind === "attempt") item.attempt++;
  if (kind === "uncertain")
    aggregate.effects = [
      {
        ...effect("pending", "IN_DOUBT"),
        execution_requirements: item.definition.execution_requirements,
      },
    ];
  if (kind === "conflict")
    aggregate.work_items.other = { ...item, definition: { ...item.definition, id: "other" } };
  if (kind === "roots") order.authority.writable_roots = [process.cwd()];
  if (kind === "contract")
    item.definition = { ...item.definition, contract_digest: hash("changed") };
  if (kind === "network") order.authority.network = "allowed";
  await expect(withKernelReworkEvidence(order, directory, record)).rejects.toThrow(
    /Semantic stop evidence|Operator recovery/,
  );
});
it.each([
  { scope_roots: ["../outside"] },
  { external_effects: ["network_read"] },
  { capabilities: ["provider_write"] },
  { resources: ["other"] },
])("refuses expansion without a grant %j", async (changes) => {
  await expect(narrowingFixture(changes)).rejects.toThrow(
    /PLAN_SCOPE_EXPANSION_REQUIRES_USER|supervisor_owned_lifecycle:kernel:provider_write/,
  );
});
it.each([{ scope_roots: [".", "src"] }, { resources: [] }])(
  "rejects a non-strict or mixed amendment %j",
  async (changes) => {
    const { record, order, directory } = await narrowingFixture(changes);
    await expect(withKernelReworkEvidence(order, directory, record)).rejects.toThrow(
      /Operator recovery/,
    );
  },
);
