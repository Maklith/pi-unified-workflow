import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export type UnifiedConfigScope = 'global' | 'project';
export type UnifiedConfigSection = 'panel' | 'subagents' | 'todo' | 'askUserQuestion' | 'background' | 'scheduler';
export type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function workflowAgentDir(): string {
  const configured = process.env.PI_CODING_AGENT_DIR?.trim();
  return configured
    ? resolve(configured.replace(/^~(?=$|[\\/])/, () => homedir()))
    : join(homedir(), '.pi', 'agent');
}

export function unifiedConfigPath(scope: UnifiedConfigScope, cwd = process.cwd()): string {
  return scope === 'global' ? join(workflowAgentDir(), 'pi-unified-workflow.json') : join(cwd, '.pi', 'pi-unified-workflow.json');
}

export function readUnifiedConfigRoot(path: string, strict = false): JsonObject {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (isObject(parsed)) return parsed;
    throw new Error('expected a JSON object');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    if (strict) throw new Error(`Cannot update invalid unified workflow settings at ${path}: ${error instanceof Error ? error.message : String(error)}`);
    console.warn(`[pi-unified-workflow] Invalid settings at ${path}: ${error instanceof Error ? error.message : String(error)}`);
    return {};
  }
}

function section(root: JsonObject, key: UnifiedConfigSection): JsonObject {
  return isObject(root[key]) ? root[key] as JsonObject : {};
}

function merge(global: JsonObject, project: JsonObject): JsonObject {
  const result = { ...global, ...project };
  if (isObject(global.guidance) || isObject(project.guidance)) result.guidance = { ...(isObject(global.guidance) ? global.guidance : {}), ...(isObject(project.guidance) ? project.guidance : {}) };
  return result;
}

export function loadUnifiedConfigSection<T extends object>(key: UnifiedConfigSection, cwd = process.cwd(), projectAllowed = true): T {
  const global = section(readUnifiedConfigRoot(unifiedConfigPath('global')), key);
  const project = projectAllowed ? section(readUnifiedConfigRoot(unifiedConfigPath('project', cwd)), key) : {};
  return merge(global, project) as T;
}

export function mergeUnifiedConfigSection<T extends object>(
  key: UnifiedConfigSection, legacy: T, cwd = process.cwd(), projectAllowed = true,
): T {
  return merge({ ...legacy } as JsonObject, loadUnifiedConfigSection<JsonObject>(key, cwd, projectAllowed)) as T;
}

function acquireLock(path: string): () => void {
  mkdirSync(dirname(path), { recursive: true });
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 200; i++) {
    try {
      const fd = openSync(path, 'wx', 0o600);
      writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
      closeSync(fd);
      return () => { try { unlinkSync(path); } catch { /* already released */ } };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      try { if (Date.now() - statSync(path).mtimeMs > 30_000) unlinkSync(path); } catch { /* concurrent release */ }
      Atomics.wait(wait, 0, 0, 5);
    }
  }
  throw new Error(`Timed out acquiring unified settings lock: ${path}`);
}

export function writePrivateJson(target: string, value: JsonObject): void {
  mkdirSync(dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    renameSync(temp, target);
  } catch (error) {
    try { if (existsSync(temp)) unlinkSync(temp); } catch { /* best effort */ }
    throw error;
  }
}

export function updateUnifiedConfig(target: string, update: (root: JsonObject) => JsonObject | undefined): void {
  const release = acquireLock(`${target}.lock`);
  try {
    const root = update(readUnifiedConfigRoot(target, true));
    if (root) writePrivateJson(target, root);
  } finally { release(); }
}
