import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { getAgentDir, ProjectTrustStore } from '@earendil-works/pi-coding-agent';
import { readUnifiedConfigRoot, unifiedConfigPath } from './unified-config.ts';

// Tools and shortcuts are registered before session_start. Only use saved
// trust at this point; never infer it merely from a project's config file.
export function allowProjectConfig(cwd = process.cwd()): boolean {
  if (!existsSync(unifiedConfigPath('project', cwd))) return false;
  try {
    const agentDir = getAgentDir();
    const decision = new ProjectTrustStore(agentDir).get(cwd);
    return decision ?? readUnifiedConfigRoot(join(agentDir, 'settings.json')).defaultProjectTrust === 'always';
  } catch {
    return false;
  }
}
