#!/usr/bin/env node
// Delete Haven's build output to reclaim disk space. Run by hand, never on a
// schedule. Made with the global `build-cleanup` agent skill; repair it with
// that skill too.
//
//   npm run clean:builds              dry run: what would go, and how big
//   npm run clean:builds -- --yes     delete it
//   npm run clean:builds -- --deps    also node_modules and iOS Pods (dry run)
//
// Only the folders listed in TARGETS are ever touched, never "everything git
// ignores": git also ignores .env, .claude/settings.local.json and .cursor/,
// which are local config, not build output.
//
// Every target names an anchor: the tracked source folder it is built from.
// A missing target with its anchor present is simply clean. A missing anchor,
// or a target git no longer ignores, means the repo layout changed and this
// list needs repairing; the summary prints those as a block to paste to an
// agent. The script always exits 0 after a run.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const TARGETS = [
  // Build output: regenerates on the next build.
  {
    path: "apps/tauri/src-tauri/target",
    anchor: "apps/tauri/src-tauri",
    what: "Rust build (desktop shell)",
  },
  {
    path: "apps/tauri/haven-voice/target",
    anchor: "apps/tauri/haven-voice",
    what: "Rust build (Linux voice sidecar)",
  },
  {
    path: "apps/tauri/src-tauri/binaries",
    anchor: "apps/tauri/src-tauri",
    what: "staged sidecar binaries",
  },
  {
    path: "apps/mobile/ios/build",
    anchor: "apps/mobile",
    what: "iOS build output",
  },
  {
    path: "apps/mobile/android/app/build",
    anchor: "apps/mobile",
    what: "Android app build output",
  },
  {
    path: "apps/mobile/android/build",
    anchor: "apps/mobile",
    what: "Android build output",
  },
  { path: "apps/mobile/dist", anchor: "apps/mobile", what: "mobile JS export" },
  {
    path: "apps/mobile/.tmp-expo-export",
    anchor: "apps/mobile",
    what: "temporary Expo export",
  },
  { path: "dist", anchor: ".", what: "web/desktop bundles and bundle checks" },
  { path: "coverage", anchor: ".", what: "test coverage reports" },
  { path: "test-reports", anchor: ".", what: "test-run logs" },
  // Dependencies: only with --deps. Restored by `npm ci` / `pod install`.
  {
    path: "node_modules",
    anchor: ".",
    what: "npm packages (root)",
    deps: true,
  },
  {
    path: "apps/mobile/node_modules",
    anchor: "apps/mobile",
    what: "npm packages (mobile)",
    deps: true,
  },
  {
    path: "apps/mobile/ios/Pods",
    anchor: "apps/mobile",
    what: "CocoaPods",
    deps: true,
  },
];

const args = new Set(process.argv.slice(2));
const known = new Set(["--yes", "--deps", "--help", "-h"]);
const unknown = [...args].filter((a) => !known.has(a));
if (args.has("--help") || args.has("-h") || unknown.length) {
  if (unknown.length) console.error(`Unknown option: ${unknown.join(" ")}`);
  console.log("Usage: npm run clean:builds -- [--yes] [--deps]");
  process.exit(unknown.length ? 2 : 0);
}
const doDelete = args.has("--yes");
const withDeps = args.has("--deps");

const git = (...a) =>
  execFileSync("git", a, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
const root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
  encoding: "utf8",
}).trim();

const isIgnored = (rel) => {
  try {
    git("check-ignore", "-q", "--", rel);
    return true;
  } catch {
    return false;
  }
};
const hasTrackedFiles = (rel) => git("ls-files", "--", rel).trim().length > 0;

// Bytes on disk, not following symlinks. Hard links count once per path.
function diskUsage(abs) {
  let total = 0;
  const stack = [abs];
  while (stack.length) {
    const p = stack.pop();
    let st;
    try {
      st = fs.lstatSync(p);
    } catch {
      continue;
    }
    total += st.blocks != null ? st.blocks * 512 : st.size;
    if (st.isDirectory()) {
      let names = [];
      try {
        names = fs.readdirSync(p);
      } catch {
        continue;
      }
      for (const n of names) stack.push(path.join(p, n));
    }
  }
  return total;
}

const fmt = (b) =>
  b >= 1024 ** 3
    ? `${(b / 1024 ** 3).toFixed(1)} GB`
    : `${(b / 1024 ** 2).toFixed(1)} MB`;

const cleaned = []; // { t, bytes }
const alreadyClean = [];
const repair = []; // human-readable reasons
const skippedDeps = [];

for (const t of TARGETS) {
  if (t.deps && !withDeps) {
    skippedDeps.push(t);
    continue;
  }
  const abs = path.resolve(root, t.path);
  if (!abs.startsWith(root + path.sep)) {
    repair.push(`${t.path}: resolves outside the repo`);
    continue;
  }

  const anchorAbs = path.resolve(root, t.anchor);
  if (
    !fs.existsSync(anchorAbs) ||
    (t.anchor !== "." && !hasTrackedFiles(t.anchor))
  ) {
    repair.push(
      `${t.path}: its source folder ${t.anchor} is gone or no longer tracked`,
    );
    continue;
  }
  if (!isIgnored(t.path)) {
    repair.push(
      `${t.path}: git no longer ignores it, so it may hold source; not touched`,
    );
    continue;
  }

  let st;
  try {
    st = fs.lstatSync(abs);
  } catch {
    alreadyClean.push(t);
    continue;
  }
  if (st.isSymbolicLink()) {
    repair.push(`${t.path}: is a symlink; not followed or deleted`);
    continue;
  }
  if (hasTrackedFiles(t.path)) {
    repair.push(`${t.path}: contains files git tracks; not touched`);
    continue;
  }

  const bytes = diskUsage(abs);
  if (doDelete) {
    try {
      fs.rmSync(abs, { recursive: true, force: true, maxRetries: 3 });
    } catch (e) {
      repair.push(`${t.path}: delete failed (${e.code ?? e.message})`);
      continue;
    }
  }
  cleaned.push({ t, bytes });
}

// Extra worktrees hold whole copies of the repo plus their own builds.
// Listed for a person to decide on; never deleted here.
const worktrees = [];
try {
  const blocks = git("worktree", "list", "--porcelain").trim().split(/\n\n+/);
  for (const b of blocks.slice(1)) {
    const wt = b.match(/^worktree (.+)$/m)?.[1];
    const branch = b.match(/^branch refs\/heads\/(.+)$/m)?.[1] ?? "(detached)";
    if (!wt) continue;
    const exists = fs.existsSync(wt);
    worktrees.push({
      wt,
      branch,
      size: exists ? fmt(diskUsage(wt)) : "folder missing (git worktree prune)",
    });
  }
} catch {
  /* not fatal */
}

const total = cleaned.reduce((s, c) => s + c.bytes, 0);
console.log(
  doDelete
    ? "\nBuild cleanup: deleted\n"
    : "\nBuild cleanup: DRY RUN (nothing deleted; add --yes)\n",
);
if (cleaned.length) {
  for (const { t, bytes } of cleaned.sort((a, b) => b.bytes - a.bytes)) {
    console.log(`  ${fmt(bytes).padStart(9)}  ${t.path}  (${t.what})`);
  }
  console.log(
    `  ${"-".repeat(9)}\n  ${fmt(total).padStart(9)}  ${doDelete ? "reclaimed" : "would be reclaimed"}`,
  );
} else {
  console.log("  Nothing to clean.");
}
if (alreadyClean.length)
  console.log(`\nAlready clean: ${alreadyClean.map((t) => t.path).join(", ")}`);
if (skippedDeps.length)
  console.log(
    `Dependencies kept (add --deps): ${skippedDeps.map((t) => t.path).join(", ")}`,
  );
if (worktrees.length) {
  console.log(
    "\nOther worktrees (not touched; remove merged ones with `git worktree remove <path>`):",
  );
  for (const w of worktrees)
    console.log(`  ${w.size.padStart(9)}  ${w.wt}  [${w.branch}]`);
}
if (repair.length) {
  console.log("\nNEEDS REPAIR. Paste this to an agent:\n");
  console.log("```");
  console.log(
    `Tell the agent: the build cleanup script (${path.relative(root, process.argv[1]) || "tooling/scripts/clean-builds.mjs"}) in ${path.basename(root)} needs repairing. Use the build-cleanup skill.`,
  );
  for (const r of repair) console.log(`- ${r}`);
  console.log("```");
}
process.exit(0);
