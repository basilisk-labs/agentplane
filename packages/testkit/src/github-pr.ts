import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

type FakeGhHandle = {
  fakeBin: string;
  logPath: string;
  scriptPath: string;
};

async function writeFakeGhScript(dir: string, body: string): Promise<FakeGhHandle> {
  const scriptPath = path.join(dir, "fake-gh.mjs");
  const ghPath = path.join(dir, process.platform === "win32" ? "gh.cmd" : "gh");
  await writeFile(scriptPath, body, "utf8");
  if (process.platform === "win32") {
    await writeFile(ghPath, '@echo off\r\nnode "%~dp0\\fake-gh.mjs" %*\r\n', "utf8");
  } else {
    await writeFile(ghPath, '#!/bin/sh\nnode "$(dirname "$0")/fake-gh.mjs" "$@"\n', "utf8");
    await chmod(ghPath, 0o755);
  }
  return { fakeBin: dir, logPath: path.join(dir, "gh.log"), scriptPath };
}

export async function installFakeGhPrLookup(opts: {
  scenarioName: string;
  branch: string;
  state?: "open" | "closed";
  mergedAt?: string | null;
  mergeCommitSha?: string | null;
  headSha?: string;
  publishRemote?: string;
  baseSha?: string;
  prNumber?: number;
  protectedBranch?: string;
}): Promise<FakeGhHandle> {
  const fakeBin = await mkdtemp(
    path.join(os.tmpdir(), `agentplane-gh-pr-lookup-${opts.scenarioName}-`),
  );
  return await writeFakeGhScript(
    fakeBin,
    [
      'import fs from "node:fs";',
      'import { execFileSync } from "node:child_process";',
      "const args = process.argv.slice(2);",
      "const logPath = process.env.AGENTPLANE_GH_LOG;",
      "if (logPath) fs.appendFileSync(logPath, `${JSON.stringify(args)}\\n`);",
      'if (args[0] === "--version") { console.log("gh version 2.80.0"); process.exit(0); }',
      'if (args[0] !== "api") { console.error("unexpected gh command"); process.exit(90); }',
      'if (args[1] === "graphql") {',
      "  console.log(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } }));",
      "  process.exit(0);",
      "}",
      'const endpoint = args[1] ?? "";',
      'const [route, query = ""] = endpoint.split("?", 2);',
      "const params = new URLSearchParams(query);",
      `const expectedHead = ${JSON.stringify(`example:${opts.branch}`)};`,
      `const pr = ${JSON.stringify({
        number: opts.prNumber ?? 321,
        html_url: `https://github.com/example/repo/pull/${opts.prNumber ?? 321}`,
        state: opts.state ?? "open",
        merged_at: opts.mergedAt ?? null,
        merge_commit_sha: opts.mergeCommitSha ?? null,
        head: { ref: opts.branch, sha: opts.headSha ?? "remote-head-sha" },
        base: { ref: "main", sha: opts.baseSha ?? "provider-base-sha" },
      })};`,
      ...(opts.publishRemote
        ? [
            `pr.head.sha = execFileSync("git", ["ls-remote", "--heads", ${JSON.stringify(opts.publishRemote)}, ${JSON.stringify(`refs/heads/${opts.branch}`)}], { encoding: "utf8" }).trim().split(/\\s+/, 1)[0] || null;`,
            `pr.base.sha = execFileSync("git", ["ls-remote", "--heads", ${JSON.stringify(opts.publishRemote)}, "refs/heads/main"], { encoding: "utf8" }).trim().split(/\\s+/, 1)[0] || null;`,
          ]
        : []),
      'if (route === "repos/example/repo/pulls" && params.get("head") === expectedHead) {',
      "  console.log(JSON.stringify([pr]));",
      "  process.exit(0);",
      "}",
      `if (route === ${JSON.stringify(`repos/example/repo/pulls/${opts.prNumber ?? 321}`)}) {`,
      "  console.log(JSON.stringify(pr));",
      "  process.exit(0);",
      "}",
      ...(opts.protectedBranch
        ? [
            `if (route === ${JSON.stringify(`repos/example/repo/branches/${opts.protectedBranch}`)}) {`,
            `  console.log(JSON.stringify(${JSON.stringify({ name: opts.protectedBranch, protected: true })}));`,
            "  process.exit(0);",
            "}",
            `if (route === ${JSON.stringify(
              `repos/example/repo/branches/${opts.protectedBranch}/protection`,
            )}) {`,
            "  console.log(JSON.stringify({ required_pull_request_reviews: { required_approving_review_count: 0 } }));",
            "  process.exit(0);",
            "}",
          ]
        : [
            "if (/^repos\\/example\\/repo\\/branches\\/[^/]+\\/protection$/.test(route)) {",
            '  console.error("HTTP 404: Branch not protected");',
            "  process.exit(1);",
            "}",
          ]),
      'console.log("[]");',
      "process.exit(0);",
      "",
    ].join("\n"),
  );
}

export async function installFakeGhPrApi(opts: {
  scenarioName: string;
  branch: string;
  existingResponse?: object[];
  createResponse: object;
  publishRemote?: string;
  createError?: string;
  rejectEnvKey?: string;
  rejectEnvValue?: string;
}): Promise<FakeGhHandle> {
  const fakeBin = await mkdtemp(
    path.join(os.tmpdir(), `agentplane-gh-pr-api-${opts.scenarioName}-`),
  );
  return await writeFakeGhScript(
    fakeBin,
    [
      'import fs from "node:fs";',
      'import { execFileSync } from "node:child_process";',
      "const args = process.argv.slice(2);",
      "const logPath = process.env.AGENTPLANE_GH_LOG;",
      "if (logPath) fs.appendFileSync(logPath, `${JSON.stringify(args)}\\n`);",
      `const rejectEnvKey = ${JSON.stringify(opts.rejectEnvKey ?? null)};`,
      `const rejectEnvValue = ${JSON.stringify(opts.rejectEnvValue ?? null)};`,
      "if (rejectEnvKey && process.env[rejectEnvKey] === rejectEnvValue) {",
      "  console.error(`unexpected env ${rejectEnvKey}`);",
      "  process.exit(1);",
      "}",
      'if (args[0] !== "api") { console.error("unexpected gh command"); process.exit(90); }',
      'const endpoint = args[1] ?? "";',
      'const [route, query = ""] = endpoint.split("?", 2);',
      "const params = new URLSearchParams(query);",
      `const expectedHead = ${JSON.stringify(`example:${opts.branch}`)};`,
      `const existingResponse = ${JSON.stringify(opts.existingResponse ?? [])};`,
      `const createResponse = ${JSON.stringify(opts.createResponse)};`,
      `const publishRemote = ${JSON.stringify(opts.publishRemote ?? null)};`,
      'const createdPath = new URL("created-pr.json", import.meta.url);',
      'const created = fs.existsSync(createdPath) ? JSON.parse(fs.readFileSync(createdPath, "utf8")) : null;',
      "const observations = [...existingResponse, ...(created ? [created] : [])];",
      "function observed(pr) {",
      "  if (!publishRemote) return pr;",
      `  const sha = execFileSync("git", ["ls-remote", "--heads", publishRemote, ${JSON.stringify(`refs/heads/${opts.branch}`)}], { encoding: "utf8" }).trim().split(/\\s+/, 1)[0] || null;`,
      `  return { ...pr, head: { ...pr.head, ref: ${JSON.stringify(opts.branch)}, sha } };`,
      "}",
      `const createError = ${JSON.stringify(opts.createError ?? null)};`,
      'let method = "GET";',
      "for (let i = 2; i < args.length; i += 1) {",
      '  if (args[i] === "-X" && typeof args[i + 1] === "string") method = String(args[i + 1]).toUpperCase();',
      "}",
      'if (route === "repos/example/repo/pulls" && method === "GET" && params.get("head") === expectedHead) {',
      "  console.log(JSON.stringify(observations.map(observed)));",
      "  process.exit(0);",
      "}",
      'if (route.startsWith("repos/example/repo/pulls/") && method === "GET") {',
      '  const prNumber = Number(route.split("/").at(-1));',
      "  const matching = observations.find((candidate) => candidate && candidate.number === prNumber);",
      "  if (matching) {",
      "    console.log(JSON.stringify(observed(matching)));",
      "    process.exit(0);",
      "  }",
      "}",
      'if (route === "repos/example/repo/pulls" && method === "POST") {',
      "  if (createError) {",
      "    console.error(createError);",
      "    process.exit(1);",
      "  }",
      '  if (args.at(-1) === "-") {',
      '    const { title, body } = JSON.parse(fs.readFileSync(0, "utf8"));',
      '    if (!("title" in createResponse)) createResponse.title = title;',
      '    if (!("body" in createResponse)) createResponse.body = body;',
      "  }",
      "  fs.writeFileSync(createdPath, JSON.stringify(createResponse));",
      "  console.log(JSON.stringify(observed(createResponse)));",
      "  process.exit(0);",
      "}",
      'console.log("[]");',
      "process.exit(0);",
      "",
    ].join("\n"),
  );
}

export async function installFakeGhPrApiRequiringPublishedPacketHead(opts: {
  scenarioName: string;
  branch: string;
  packetCommitSubject: string;
  publishRemote: string;
}): Promise<FakeGhHandle> {
  const fakeBin = await mkdtemp(
    path.join(os.tmpdir(), `agentplane-gh-pr-api-head-${opts.scenarioName}-`),
  );
  return await writeFakeGhScript(
    fakeBin,
    [
      'import fs from "node:fs";',
      'import { execFileSync } from "node:child_process";',
      "const args = process.argv.slice(2);",
      "const logPath = process.env.AGENTPLANE_GH_LOG;",
      "if (logPath) fs.appendFileSync(logPath, `${JSON.stringify(args)}\\n`);",
      'if (args[0] !== "api") { console.error("unexpected gh command"); process.exit(90); }',
      'const endpoint = args[1] ?? "";',
      'const [route, query = ""] = endpoint.split("?", 2);',
      "const params = new URLSearchParams(query);",
      `const expectedHead = ${JSON.stringify(`example:${opts.branch}`)};`,
      `const requiredSubject = ${JSON.stringify(opts.packetCommitSubject)};`,
      `const publishRemote = ${JSON.stringify(opts.publishRemote)};`,
      'const createdPath = new URL("created-pr.json", import.meta.url);',
      "function observed() {",
      `  const sha = execFileSync("git", ["ls-remote", "--heads", publishRemote, ${JSON.stringify(`refs/heads/${opts.branch}`)}], { encoding: "utf8" }).trim().split(/\\s+/, 1)[0] || null;`,
      `  return { ...JSON.parse(fs.readFileSync(createdPath, "utf8")), number: 888, html_url: "https://github.com/example/repo/pull/888", state: "open", merged_at: null, merge_commit_sha: null, head: { ref: ${JSON.stringify(opts.branch)}, sha }, base: { ref: "main" } };`,
      "}",
      'let method = "GET";',
      "for (let i = 2; i < args.length; i += 1) {",
      '  if (args[i] === "-X" && typeof args[i + 1] === "string") method = String(args[i + 1]).toUpperCase();',
      "}",
      'if (route === "repos/example/repo/pulls" && method === "GET" && params.get("head") === expectedHead) {',
      "  console.log(JSON.stringify(fs.existsSync(createdPath) ? [observed()] : []));",
      "  process.exit(0);",
      "}",
      'if (route === "repos/example/repo/pulls/888" && method === "GET" && fs.existsSync(createdPath)) {',
      "  console.log(JSON.stringify(observed()));",
      "  process.exit(0);",
      "}",
      'if (route === "repos/example/repo/pulls" && method === "POST") {',
      '  const subject = execFileSync("git", ["log", "-1", "--pretty=%s"], { cwd: process.cwd(), encoding: "utf8" }).trim();',
      '  const localHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: process.cwd(), encoding: "utf8" }).trim();',
      '  const publishBranch = expectedHead.split(":", 2)[1];',
      '  const remoteHeadRaw = execFileSync("git", ["ls-remote", "--heads", publishRemote, `refs/heads/${publishBranch}`], { cwd: process.cwd(), encoding: "utf8" }).trim();',
      String.raw`  const remoteHead = remoteHeadRaw.length > 0 ? remoteHeadRaw.split(/\s+/, 1)[0] : "";`,
      "  if (logPath) fs.appendFileSync(logPath, `${JSON.stringify({ subject, localHead, remoteHead, publishBranch })}\\n`);",
      "  if (subject !== requiredSubject || remoteHead !== localHead) {",
      `    console.error(${JSON.stringify('gh: HTTP 422: Validation Failed ({"message":"Validation Failed","errors":[{"resource":"PullRequest","field":"head","code":"invalid","message":"Head sha can\'t be blank"}]})')});`,
      "    process.exit(1);",
      "  }",
      '  const { title, body } = JSON.parse(fs.readFileSync(0, "utf8"));',
      "  fs.writeFileSync(createdPath, JSON.stringify({ title, body }));",
      "  console.log(JSON.stringify(observed()));",
      "  process.exit(0);",
      "}",
      'console.log("[]");',
      "process.exit(0);",
      "",
    ].join("\n"),
  );
}
