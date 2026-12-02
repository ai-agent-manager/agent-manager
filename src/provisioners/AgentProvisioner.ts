/**
 * Base class for harness agent provisioners.
 *
 * Harness agents are installed to tool-specific agents directories (e.g.,
 * ~/.claude/agents, ~/.cursor/agents) and use composition at install time
 * to merge root AGENT.md with tool adapter frontmatter and body.
 */

import { readdir, rm, copyFile } from 'node:fs/promises';
import path from 'node:path';
import type { AgentInfo } from '../bundle/scanner.js';
import type { AgentDependencies } from '../bundle/manifest.js';
import type { InstallScope } from '../config/scopes.js';
import type { SkillSourcePin } from '../bundle/skill-source.js';
import type {
  DependencyCheck,
  InstalledAgent,
  InstallResult,
  UninstallResult,
  AgentProvisionerInterface,
} from './types.js';
import { composeAgent } from '../lib/agent-composer.js';
import { ensureDir, pathExists, writeFileAtomic } from '../lib/fs.js';
import { recordInstall, removeInstallRecord, readConfig } from '../bundle/cache.js';
import { recordRepoInstall, removeRepoInstallRecord, readRepoConfig } from '../bundle/repo-config.js';
import { createSkillProvisioner } from './registry.js';

type AgentInstallRecord = {
  bundleVersion?: string;
  installedAt: string;
  method: 'symlink' | 'copy'; // Match the stored record type
  sourcePin?: SkillSourcePin;
  dependencies?: string[];
  /** Native basename this record was installed as (e.g. "name.md", "name.agent.md"). */
  linkName?: string;
  /** Native basenames this install owns under the agents dir (profile file plus any copied siblings). */
  installedFiles?: string[];
};

/**
 * Native on-disk filename suffix each harness expects directly under its
 * agents directory. Closed map: every tool ID this provisioner hierarchy
 * supports must have an entry here, and install/discovery/uninstall all
 * derive their filename handling from it so they cannot drift apart.
 */
const NATIVE_AGENT_FILE_SUFFIXES: Record<string, string> = {
  'claude-code': '.md',
  cursor: '.md',
  'github-copilot': '.agent.md',
};

function getNativeAgentFileSuffix(toolId: string): string {
  const suffix = NATIVE_AGENT_FILE_SUFFIXES[toolId];
  if (!suffix) {
    throw new Error(`No native agent file suffix configured for provisioner "${toolId}"`);
  }
  return suffix;
}

/**
 * Abstract base class for harness agent provisioners.
 *
 * Subclasses must implement:
 * - `id`: The tool identifier (e.g., 'claude-code', 'cursor')
 * - `name`: Human-readable tool name
 * - `getAgentsDir()`: System-wide agents directory path
 * - `getRepoAgentsDir(repoRoot)`: Repo-scoped agents directory path
 */
export abstract class AgentProvisioner implements AgentProvisionerInterface {
  abstract readonly id: string;
  abstract readonly name: string;
  readonly type = 'agent' as const;

  protected readonly scope: InstallScope;
  protected readonly repoRoot: string | undefined;

  constructor(options?: { scope?: InstallScope; repoRoot?: string }) {
    this.scope = options?.scope ?? 'system';
    this.repoRoot = options?.repoRoot;

    if (this.scope === 'repo' && !this.repoRoot) {
      throw new Error('repoRoot is required when scope is "repo"');
    }
  }

  /** Subclasses return the tool's system-wide agents directory */
  abstract getAgentsDir(): string;

  /** Subclasses return the tool's repo-scoped agents directory */
  abstract getRepoAgentsDir(repoRoot: string): string;

  /** Resolve the effective agents directory based on scope */
  getEffectiveAgentsDir(): string {
    if (this.scope === 'repo' && this.repoRoot) {
      return this.getRepoAgentsDir(this.repoRoot);
    }
    return this.getAgentsDir();
  }

  /** The native on-disk filename for a logical agent name, per this provisioner's harness convention. */
  protected getNativeFileName(logicalName: string): string {
    return `${logicalName}${getNativeAgentFileSuffix(this.id)}`;
  }

  /** The logical agent name for a native on-disk filename, or null if it doesn't match this harness's suffix. */
  protected getLogicalNameFromNativeFileName(fileName: string): string | null {
    const suffix = getNativeAgentFileSuffix(this.id);
    if (!fileName.endsWith(suffix)) return null;
    return fileName.slice(0, -suffix.length);
  }

  async detect(): Promise<{ available: boolean; reason?: string }> {
    return { available: true };
  }

  async getInstalled(): Promise<InstalledAgent[]> {
    const agentsDir = this.getEffectiveAgentsDir();
    if (!(await pathExists(agentsDir))) return [];

    // Agent installs are tracked with <tool-id>-agents key
    const stateKey = `${this.id}-agents`;
    let installRecords: Record<string, AgentInstallRecord> = {};

    if (this.scope === 'repo' && this.repoRoot) {
      const repoConfig = await readRepoConfig(this.repoRoot);
      installRecords = repoConfig?.installations[stateKey] ?? {};
    } else {
      const config = await readConfig();
      installRecords = config.installations[stateKey] ?? {};
    }

    const installed: InstalledAgent[] = [];
    const coveredFiles = new Set<string>();

    // Check tracked installs, resolving each to its recorded native file
    // (falling back to the provisioner's naming convention for older/test records).
    for (const [agentName, record] of Object.entries(installRecords)) {
      const nativeFileName = record.linkName ?? this.getNativeFileName(agentName);
      const agentPath = path.join(agentsDir, nativeFileName);
      if (!(await pathExists(agentPath))) continue;

      coveredFiles.add(nativeFileName);
      for (const fileName of record.installedFiles ?? []) coveredFiles.add(fileName);

      installed.push({
        kind: 'agent',
        name: agentName,
        bundleVersion: record.bundleVersion ?? 'unknown',
        installedAt: record.installedAt ?? 'unknown',
        method: 'copy',
        path: agentPath,
        tools: [this.id], // Agent is installed for this tool
      });
    }

    // Check for orphaned installs: native-suffix files not tracked in state.
    // Non-matching files, sibling files owned by a tracked record, and
    // directories (including the obsolete <name>/AGENT.md layout) are ignored.
    const entries = await readdir(agentsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (coveredFiles.has(entry.name)) continue;

      const logicalName = this.getLogicalNameFromNativeFileName(entry.name);
      if (logicalName === null) continue;

      installed.push({
        kind: 'agent',
        name: logicalName,
        bundleVersion: 'unknown',
        installedAt: 'unknown',
        method: 'copy',
        path: path.join(agentsDir, entry.name),
        tools: [this.id],
      });
    }

    return installed;
  }

  async installAgents(
    agents: AgentInfo[],
    bundleVersion: string,
    sourcePin?: SkillSourcePin,
  ): Promise<InstallResult> {
    const agentsDir = this.getEffectiveAgentsDir();
    await ensureDir(agentsDir);

    const result: InstallResult = { installed: [], errors: [] };

    for (const agent of agents) {
      try {
        // Compose the agent for this tool
        const composed = await composeAgent(agent.dirPath, this.id);

        // Write the composed profile directly as the harness's native flat file
        const nativeFileName = this.getNativeFileName(agent.dirName);
        const targetPath = path.join(agentsDir, nativeFileName);
        await writeFileAtomic(targetPath, composed.content);

        // Copy sibling files from the tool adapter directory alongside it,
        // tracking every basename this install owns for clean uninstall.
        const installedFiles = [nativeFileName];
        for (const siblingFile of composed.siblingFiles) {
          const fileName = path.basename(siblingFile);
          await copyFile(siblingFile, path.join(agentsDir, fileName));
          installedFiles.push(fileName);
        }

        // Record the installation
        const record: AgentInstallRecord = {
          bundleVersion: bundleVersion || undefined,
          installedAt: new Date().toISOString(),
          method: 'copy',
          sourcePin,
          linkName: nativeFileName,
          installedFiles,
          dependencies: agent.dependencies?.skills,
        };

        const stateKey = `${this.id}-agents`;
        if (this.scope === 'repo' && this.repoRoot) {
          await recordRepoInstall(this.repoRoot, stateKey, agent.dirName, record, bundleVersion || undefined);
        } else {
          await recordInstall(stateKey, agent.dirName, record);
        }

        result.installed.push({
          name: agent.dirName,
          method: 'copy',
          path: targetPath,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        result.errors.push({
          name: agent.dirName,
          error: message,
        });
      }
    }

    return result;
  }

  /**
   * Check which skills from dependencies are already installed.
   * A skill counts as installed when agentman installed it (under any link
   * name), or when a skill agentman did not install occupies its folder or
   * declares its name — the latter is also reported in `unmanaged`.
   */
  async checkDependencies(dependencies: AgentDependencies): Promise<DependencyCheck> {
    const skillProvisioner = createSkillProvisioner(this.id, this.scope, this.repoRoot);
    const managed = await skillProvisioner.findManagedSkillIds(dependencies.skills);
    const clashes = await skillProvisioner.findUnmanagedClashes(
      dependencies.skills
        .filter((skill) => !managed.has(skill))
        .map((skill) => ({ linkName: skill, name: skill })),
    );

    const unmanaged = dependencies.skills.filter((s) => clashes.has(s));
    const installed = dependencies.skills.filter((s) => managed.has(s) || clashes.has(s));
    const missing = dependencies.skills.filter((s) => !installed.includes(s));
    return { installed, missing, unmanaged, clashes: Object.fromEntries(clashes) };
  }

  async uninstallAgents(names: string[]): Promise<UninstallResult> {
    const agentsDir = this.getEffectiveAgentsDir();
    const result: UninstallResult = { removed: [], errors: [] };

    const stateKey = `${this.id}-agents`;
    let installRecords: Record<string, AgentInstallRecord> = {};
    if (this.scope === 'repo' && this.repoRoot) {
      const repoConfig = await readRepoConfig(this.repoRoot);
      installRecords = repoConfig?.installations[stateKey] ?? {};
    } else {
      const config = await readConfig();
      installRecords = config.installations[stateKey] ?? {};
    }

    for (const name of names) {
      try {
        // Remove exactly the files this install owns: the recorded native
        // profile plus any recorded siblings, or the convention-derived
        // native file when no record exists (e.g. an orphaned install).
        const record = installRecords[name];
        const filesToRemove = record?.installedFiles ?? [record?.linkName ?? this.getNativeFileName(name)];

        for (const fileName of filesToRemove) {
          const filePath = path.join(agentsDir, fileName);
          if (await pathExists(filePath)) {
            await rm(filePath, { force: true });
          }
        }

        // Remove from state
        if (this.scope === 'repo' && this.repoRoot) {
          await removeRepoInstallRecord(this.repoRoot, stateKey, name);
        } else {
          await removeInstallRecord(stateKey, name);
        }

        result.removed.push({ name });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        result.errors.push({ name, error: message });
      }
    }

    return result;
  }
}
