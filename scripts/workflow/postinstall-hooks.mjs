import { execFileSync, spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";
import path from "node:path";

function installHooks() {
  // Archives and linked worktrees must not install into a parent or shared repository.
  const metadata = lstatSync(".git", { throwIfNoEntry: false });
  if (!metadata) return;
  if (!metadata.isDirectory()) {
    console.warn("Shared or redirected checkout. Verify required hooks with their owner.");
    return;
  }

  const git = spawnSync("git", ["rev-parse", "--git-path", "hooks"], { encoding: "utf8" });
  if (git.error?.code === "ENOENT") return;
  if (git.error) throw git.error;
  if (git.status !== 0) throw new Error(git.stderr || "Cannot locate Git hooks");

  const hooks = path.resolve(".git/hooks");
  const dir = lstatSync(hooks, { throwIfNoEntry: false });
  if (path.resolve(git.stdout.trimEnd()) !== hooks || (dir && !dir.isDirectory())) {
    console.warn("Keeping redirected Git hooks. Verify required hooks with their owner.");
    return;
  }

  // Lefthook renames existing hooks to .old and fails if that backup already exists.
  const required = ["pre-commit", "commit-msg", "pre-push"];
  const inspect = (name) => lstatSync(path.join(hooks, name), { throwIfNoEntry: false });
  if ([...required, "post-merge"].some(inspect)) {
    console.warn(
      "Keeping existing Git hooks. Contents and freshness are unverified. Review with the hook owner before refreshing stale hooks.",
    );
  } else {
    execFileSync("lefthook", ["install"], { stdio: "inherit" });
  }

  const missing = required.filter((name) => {
    const file = inspect(name);
    return (
      !file?.isFile() || file.size === 0 || (process.platform !== "win32" && !(file.mode & 0o111))
    );
  });
  if (missing.length > 0) {
    console.error(
      `Missing or unverifiable required Git hooks: ${missing.join(", ")}. ` +
        "Back up hooks and .old files. Restore missing hooks with their owner. " +
        "Do not overwrite managed or user hooks. See docs/developer/code-quality.mdx.",
    );
    process.exitCode = 1;
  }
}

installHooks();
