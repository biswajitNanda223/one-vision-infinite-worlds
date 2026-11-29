// Runs on `npm install`. Points git at the committed hooks in .husky/.
// Must never fail: CI, tarballs and sparse checkouts may have no .git or hooks.
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";

try {
  if (existsSync(".git") && existsSync(".husky")) {
    execFileSync("git", ["config", "core.hooksPath", ".husky"], { stdio: "ignore" });
  }
} catch {
  // best-effort only
}
