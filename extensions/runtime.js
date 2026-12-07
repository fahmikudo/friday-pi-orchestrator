export const MODULE_VERSION = "2.0.2";

import { randomUUID } from "node:crypto";
import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";

export async function exists(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function atomicWriteFile(targetPath, content) {
  await mkdir(dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.tmp-${process.pid}-${Date.now()}-${randomUUID()}`;
  await writeFile(tmp, content, "utf8");
  await rename(tmp, targetPath);
}

export async function atomicJson(targetPath, value) {
  await atomicWriteFile(targetPath, `${JSON.stringify(value, null, 2)}\n`);
}

export async function readJson(targetPath, fallback = undefined) {
  try {
    return JSON.parse(await readFile(targetPath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT" && fallback !== undefined) return fallback;
    throw error;
  }
}

export function stateQueueTarget(root) {
  return resolve(root, ".pi-work", "runtime", "orchestrator-state.lock");
}

export function normalizeToolPath(value) {
  const raw = String(value ?? "");
  return raw.startsWith("@") ? raw.slice(1) : raw;
}

export function isInsideDir(baseDir, candidatePath) {
  const base = resolve(baseDir);
  const candidate = resolve(candidatePath);
  const rel = relative(base, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function isInsidePiWork(root, candidatePath) {
  return isInsideDir(resolve(root, ".pi-work"), candidatePath);
}

export function assertSafeId(value, label = "id") {
  const id = String(value ?? "").trim();
  if (!id || id.includes("..") || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) {
    throw new Error(`Invalid ${label}: ${value}`);
  }
  return id;
}

export function assertSafeWorkId(id) {
  return assertSafeId(id, "work id");
}

export function assertSafeBacklogId(id) {
  return assertSafeId(id, "backlog id");
}

export function assertContainedPath(baseDir, candidatePath, label = "path") {
  const resolvedBase = resolve(baseDir);
  const resolvedCandidate = resolve(candidatePath);
  if (!isInsideDir(resolvedBase, resolvedCandidate) || resolvedCandidate === resolvedBase) {
    throw new Error(`Invalid ${label}: path escapes base directory`);
  }
  return resolvedCandidate;
}

export function commandTouchesPiWork(command) {
  return /(^|[\s"'`])\.pi-work(?:[\/\\\s"'`]|$)/.test(String(command ?? ""));
}
