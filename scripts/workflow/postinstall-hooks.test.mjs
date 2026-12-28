import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const required = ["pre-commit", "commit-msg", "pre-push"];
const script = path.join(import.meta.dirname, "postinstall-hooks.mjs");

function fixture(t) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "postinstall-hooks-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = {
    PATH: cwd + path.delimiter + process.env.PATH,
    HOME: cwd,
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_CEILING_DIRECTORIES: cwd,
  };
  writeFileSync(
    path.join(cwd, "lefthook"),
    '#!/bin/sh\necho "$@" >> calls\nexit "${RESULT:-0}"\n',
    { mode: 0o755 },
  );
  const git = (...args) => execFileSync("git", args, { cwd, env });
  const run = () => spawnSync(process.execPath, [script], { cwd, env, encoding: "utf8" });
  const hooks = path.join(cwd, ".git", "hooks");
  const calls = path.join(cwd, "calls");
  const init = () => {
    git("init", "--quiet", "--template=");
    mkdirSync(hooks, { recursive: true });
  };
  return { cwd, env, git, run, hooks, calls, init };
}

test("installs over Git samples and surfaces installer errors", (t) => {
  const { init, env, run, hooks, calls } = fixture(t);
  init();
  writeFileSync(path.join(hooks, "pre-commit.sample"), "");
  const result = run();
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /Missing or unverifiable required Git hooks: pre-commit, commit-msg, pre-push/,
  );
  assert.equal(readFileSync(calls, "utf8"), "install\n");
  env.RESULT = "7";
  const failure = run();
  assert.equal(failure.status, 1);
  assert.match(failure.stderr, /Command failed: lefthook install/);
  assert.equal(readFileSync(calls, "utf8"), "install\ninstall\n");
});

for (const name of [...required, "post-merge"]) {
  test(`keeps existing ${name} and backup`, (t) => {
    const { init, run, hooks, calls } = fixture(t);
    init();
    const file = path.join(hooks, name);
    const content = name === "pre-push" ? "# user hook" : "# agentplane-hook-shim";
    writeFileSync(file, content, { mode: 0o755 });
    writeFileSync(file + ".old", "backup");
    const result = run();
    assert.equal(result.status, 1);
    const missing = required.filter((hook) => hook !== name);
    assert.ok(result.stderr.includes("required Git hooks: " + missing.join(", ") + "."));
    assert.match(result.stderr, /Do not overwrite managed or user hooks/);
    assert.equal(existsSync(calls), false);
    assert.equal(readFileSync(file, "utf8"), content);
    assert.equal(readFileSync(file + ".old", "utf8"), "backup");
  });
}

test("leaves archives, linked checkouts and custom hooks paths alone", (t) => {
  const { cwd, init, git, run, calls } = fixture(t);
  assert.equal(run().status, 0);
  const marker = path.join(cwd, ".git");
  writeFileSync(marker, "gitdir: ../shared\n");
  assert.equal(run().status, 0);
  rmSync(marker);
  init();
  git("config", "--local", "core.hooksPath", "custom");
  assert.equal(run().status, 0);
  assert.equal(existsSync(calls), false);
});

test("preserves dangling hook symlinks", (t) => {
  const { init, run, hooks, calls } = fixture(t);
  init();
  symlinkSync("missing", path.join(hooks, "commit-msg"));
  assert.equal(run().status, 1);
  assert.equal(existsSync(calls), false);
});

test("reports both gaps around a lone stale Lefthook pre-push", (t) => {
  const { init, run, hooks, calls } = fixture(t);
  init();
  const file = path.join(hooks, "pre-push");
  const old = '#!/bin/sh\ncall_lefthook run "pre-push" "$@"\n';
  writeFileSync(file, old, { mode: 0o755 });
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /required Git hooks: pre-commit, commit-msg\./);
  assert.equal(readFileSync(file, "utf8"), old);
  assert.equal(existsSync(calls), false);
});

for (const content of ["# agentplane-hook-shim", "# user hook", "call_lefthook()"]) {
  test(`preserves a complete set (${content}) and flags a missing pre-push`, (t) => {
    const { init, run, hooks, calls } = fixture(t);
    init();
    for (const name of required) writeFileSync(path.join(hooks, name), content, { mode: 0o755 });
    const result = run();
    assert.equal(result.status, 0);
    assert.match(result.stderr, /freshness are unverified/);
    for (const name of required)
      assert.equal(readFileSync(path.join(hooks, name), "utf8"), content);
    rmSync(path.join(hooks, "pre-push"));
    const partial = run();
    assert.equal(partial.status, 1);
    assert.match(partial.stderr, /required Git hooks: pre-push\./);
    assert.equal(existsSync(calls), false);
  });
}

test("reports empty or non-executable hooks without replacing them", (t) => {
  const { init, run, hooks, calls } = fixture(t);
  init();
  writeFileSync(path.join(hooks, "pre-commit"), "", { mode: 0o755 });
  writeFileSync(path.join(hooks, "commit-msg"), "# user", { mode: 0o600 });
  writeFileSync(path.join(hooks, "pre-push"), "# user", { mode: 0o755 });
  const result = run();
  assert.equal(result.status, 1);
  const missing = process.platform === "win32" ? "pre-commit" : "pre-commit, commit-msg";
  assert.ok(result.stderr.includes("required Git hooks: " + missing + "."));
  assert.equal(existsSync(calls), false);
});

const root = path.resolve(import.meta.dirname, "../..");
const dependency = path.join(root, "node_modules/lefthook");
const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));

test("the Lefthook pin and patch agree in the manifest and frozen lock", () => {
  const version = manifest.devDependencies.lefthook;
  assert.match(version, /^\d+\.\d+\.\d+$/u);
  const key = `lefthook@${version}`;
  const patch = `patches/${key}.patch`;
  const lock = JSON.parse(
    execFileSync(
      "bun",
      ["-e", 'console.log(JSON.stringify(Bun.JSONC.parse(await Bun.file("bun.lock").text())))'],
      { cwd: root, encoding: "utf8" },
    ),
  );
  assert.equal(lock.workspaces[""].devDependencies.lefthook, version);
  assert.equal(lock.packages.lefthook[0], key);
  for (const config of [manifest, lock]) {
    const patches = config.patchedDependencies ?? {};
    assert.deepEqual(
      Object.keys(patches).filter((name) => name.startsWith("lefthook@")),
      [key],
    );
    assert.equal(patches[key], patch);
  }
  assert.ok(
    readFileSync(path.join(root, patch), "utf8").startsWith(
      "diff --git a/postinstall.js b/postinstall.js",
    ),
  );
});

test("Bun installed the pinned Lefthook with an inert dependency postinstall", () => {
  const installed = JSON.parse(readFileSync(path.join(dependency, "package.json"), "utf8"));
  assert.equal(installed.version, manifest.devDependencies.lefthook);
  assert.equal(installed.scripts.postinstall, "node postinstall.js");
  const source = readFileSync(path.join(dependency, "postinstall.js"), "utf8");
  assert.equal(
    source.trim(),
    "// AgentPlane installs hooks from the root postinstall after checking ownership.",
  );
});
