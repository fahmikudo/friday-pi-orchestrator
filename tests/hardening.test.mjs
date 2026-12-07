import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  detectDomains,
  detectRisks,
  isTerminalWorkStatus,
  looksLikeMutatingBash,
  resolveSkills,
  triage,
} from "../extensions/core.js";
import { atomicJson, readJson } from "../extensions/runtime.js";
import {
  ensureWorkspace,
  loadManifest,
  setActiveWork,
  updateWorkflowPolicy,
} from "../extensions/store.js";
import {
  loadBacklog,
  reconcileBacklogWorkStates,
} from "../extensions/backlog.js";

function section(text, startToken, endToken) {
  const start = text.indexOf(startToken);
  const end = text.indexOf(endToken, start);
  assert.ok(start >= 0 && end > start, `Missing section from ${startToken} to ${endToken}`);
  return text.slice(start, end);
}

async function listSkillDirs(dir) {
  const names = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      names.push(...await listSkillDirs(full));
    } else if (entry.isFile() && entry.name === "SKILL.md") {
      names.push(basename(dirname(full)));
    }
  }
  return names;
}

test("looksLikeMutatingBash ignores benign redirections and quoted operators", () => {
  const readOnly = [
    "ls -la src 2>/dev/null",
    "command -v node >/dev/null 2>&1",
    "awk '$1 > 0' file.txt",
    "jq '.x > 1' data.json",
    "grep 'a>b' README.md",
    'echo "rm -rf /tmp/foo"',
    "sed 's/a/b/' file.txt",
    "npm test",
    "git status",
  ];
  for (const cmd of readOnly) {
    assert.equal(looksLikeMutatingBash(cmd), false, `Expected read-only: ${cmd}`);
  }
});

test("looksLikeMutatingBash catches redirections, interpreters, and fs mutations", () => {
  const mutating = [
    "echo hi > out.txt",
    "cmd 2>err.txt",
    "echo ok;rm -rf .pi-work",
    "chmod +x script.sh",
    "ln -s a b",
    "patch -p1 < fix.patch",
    "sed -i 's/a/b/' file.txt",
    'node -e "console.log(1)"',
    'python3 -c "print(1)"',
    "npm install lodash",
    'git commit -m "x"',
  ];
  for (const cmd of mutating) {
    assert.equal(looksLikeMutatingBash(cmd), true, `Expected mutating: ${cmd}`);
  }
});

test("word-boundary triage avoids substring domain collisions", () => {
  const backendOnly = triage("build a stable backend service with graceful shutdown and prefix formatting");
  assert.deepEqual(backendOnly.domains, ["backend"]);
  assert.deepEqual(backendOnly.risks, []);
  assert.equal(backendOnly.type, "SMALL");

  assert.deepEqual(detectDomains("author rapid capability check on linux"), ["application"]);
  assert.deepEqual(detectRisks("author rapid capability check on linux"), []);
  assert.deepEqual(detectDomains("Go, PostgreSQL service"), ["database", "backend"]);
});

test("terminal work status helper covers COMPLETE and CANCELLED across hooks", async () => {
  assert.equal(isTerminalWorkStatus("COMPLETE"), true);
  assert.equal(isTerminalWorkStatus("CANCELLED"), true);
  assert.equal(isTerminalWorkStatus("IN_PROGRESS"), false);
  assert.equal(isTerminalWorkStatus("BLOCKED"), false);
  assert.equal(isTerminalWorkStatus("WAITING_APPROVAL"), false);

  const indexText = await readFile(new URL("../extensions/index.ts", import.meta.url), "utf8");
  const beforeStart = section(indexText, 'pi.on("before_agent_start"', 'pi.on("tool_call"');
  const toolCall = section(indexText, 'pi.on("tool_call"', 'pi.on("tool_result"');
  const toolResult = indexText.slice(indexText.indexOf('pi.on("tool_result"'));

  assert.match(beforeStart, /isTerminalWorkStatus\(manifest\.status\)/);
  assert.match(toolCall, /isTerminalWorkStatus\(activeManifest\.status\)/);
  assert.match(toolResult, /isTerminalWorkStatus\(manifest\.status\)/);
});

test("path traversal and invalid IDs are rejected by store and backlog", async () => {
  const root = await mkdtemp(join(tmpdir(), "friday-hardening-ids-"));
  await ensureWorkspace(root);
  try {
    for (const badId of ["../project.json", "../../etc/passwd", "a/b", ""]) {
      await assert.rejects(() => loadManifest(root, badId), /Invalid work id/);
      await assert.rejects(() => setActiveWork(root, badId), /Invalid work id/);
      await assert.rejects(() => loadBacklog(root, badId), /Invalid backlog id/);
      if (badId) {
        await assert.rejects(() => reconcileBacklogWorkStates(root, badId), /Invalid backlog id/);
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("human-only governance actions are removed from LLM orchestrator tool and policy validation is strict", async () => {
  const indexText = await readFile(new URL("../extensions/index.ts", import.meta.url), "utf8");
  const actionsBlock = section(indexText, "const ORCHESTRATOR_ACTIONS", "const VERDICTS");
  for (const restricted of ["cancel_work", "update_workflow_policy", "update_model_profile", "request_rework"]) {
    assert.doesNotMatch(actionsBlock, new RegExp(`"${restricted}"`), `Expected ${restricted} excluded from ORCHESTRATOR_ACTIONS`);
  }
  for (const command of ["cancel-work", "orchestrator-settings", "rework"]) {
    assert.match(indexText, new RegExp(`registerCommand\\("${command}"`), `Expected /${command} command registered`);
  }

  const root = await mkdtemp(join(tmpdir(), "friday-hardening-policy-"));
  await ensureWorkspace(root);
  try {
    await assert.rejects(() => updateWorkflowPolicy(root, { unknownFlag: true }), /Unknown workflow policy key/);
    await assert.rejects(() => updateWorkflowPolicy(root, { autoContinueSafeStages: "false" }), /must be a boolean/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("all 62 bundled skills are deterministically routed in core.js", async () => {
  const skillsRoot = fileURLToPath(new URL("../skills", import.meta.url));
  const bundledSkills = (await listSkillDirs(skillsRoot)).sort();
  assert.equal(bundledSkills.length, 62);

  const coreText = await readFile(new URL("../extensions/core.js", import.meta.url), "utf8");
  const routed = new Set([...coreText.matchAll(/skills\.add\("([^"]+)"\)/g)].map((m) => m[1]));
  const unrouted = bundledSkills.filter((name) => !routed.has(name));
  assert.deepEqual(unrouted, []);

  const bugfixSkills = resolveSkills({
    type: "BUGFIX",
    currentStage: "IMPLEMENT",
    domains: ["backend"],
    risks: [],
    request: "fix panic in handler",
  });
  assert.ok(bugfixSkills.includes("systematic-debugging"));

  const formSkills = resolveSkills({
    type: "MEDIUM",
    currentStage: "IMPLEMENT",
    domains: ["frontend"],
    risks: [],
    request: "build user profile form with validation",
  });
  assert.ok(formSkills.includes("frontend-form-engineering"));
  assert.ok(formSkills.includes("accessibility"));

  const querySkills = resolveSkills({
    type: "MEDIUM",
    currentStage: "IMPLEMENT",
    domains: ["database"],
    risks: ["data_change"],
    request: "optimize slow query index",
  });
  assert.ok(querySkills.includes("query-performance"));

  const verifySkills = resolveSkills({
    type: "LARGE",
    currentStage: "VERIFY",
    domains: ["frontend", "backend"],
    risks: [],
  });
  assert.ok(verifySkills.includes("e2e-testing"));
  assert.ok(verifySkills.includes("production-readiness"));

  const infraSkills = resolveSkills({
    type: "MEDIUM",
    currentStage: "DESIGN",
    domains: ["infrastructure"],
    risks: ["operational"],
    request: "add ci/cd pipeline and metrics",
  });
  assert.ok(infraSkills.includes("ci-cd"));
  assert.ok(infraSkills.includes("observability"));
});

test("shared atomic FS helpers and single-lock command hygiene", async () => {
  const storeText = await readFile(new URL("../extensions/store.js", import.meta.url), "utf8");
  const backlogText = await readFile(new URL("../extensions/backlog.js", import.meta.url), "utf8");
  assert.doesNotMatch(storeText, /async function atomicJson\(/);
  assert.doesNotMatch(backlogText, /async function atomicJson\(/);
  assert.match(storeText, /atomicJson[\s\S]*from "\.\/runtime\.js"/);
  assert.match(backlogText, /atomicJson[\s\S]*from "\.\/runtime\.js"/);

  const root = await mkdtemp(join(tmpdir(), "friday-hardening-atomic-"));
  try {
    const target = join(root, "concurrent.json");
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => atomicJson(target, { seq: i })),
    );
    const result = await readJson(target);
    assert.equal(typeof result.seq, "number");
  } finally {
    await rm(root, { recursive: true, force: true });
  }

  const indexText = await readFile(new URL("../extensions/index.ts", import.meta.url), "utf8");
  const workVerify = section(indexText, 'pi.registerCommand("work-verify"', 'pi.registerCommand("approve"');
  const promoteCr = section(indexText, 'pi.registerCommand("promote-cr"', 'pi.registerCommand("resolve-cr"');
  assert.equal((workVerify.match(/withStateMutation\(/g) ?? []).length, 1);
  assert.equal((promoteCr.match(/withStateMutation\(/g) ?? []).length, 1);
});
