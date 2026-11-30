import { withMutation, OperationConflictError } from '../lib/mutation.js';
import { readConfig, getRecordVersion } from '../bundle/cache.js';
import { readRepoConfig } from '../bundle/repo-config.js';
import { findRepoRoot } from '../lib/repo.js';
import type { InstallScope } from '../config/scopes.js';
import type { SkillSourcePin } from '../bundle/skill-source.js';
import type { InstallResult, UninstallResult } from '../provisioners/types.js';
import { createSkillProvisioner } from '../provisioners/registry.js';
import { createAgentProvisioner } from '../provisioners/agent-registry.js';
import { installFromRepo, installFromGitClone, installFromArtefact, installFromBundle } from './install.js';

/** Supplies a bearer token for a pinned content URL when one is available. */
export type AccessTokenProvider = (contentUrl: string) => Promise<string | undefined>;

/** Suffix used for state keys that track harness agent installs, e.g. "claude-code-agents". */
const AGENT_STATE_KEY_SUFFIX = '-agents';

/** Explicit repository context for callers that do not run inside the target repo. */
export interface ManageOptions {
  repoRoot?: string;
  /** Aborts an update's network acquisition; the commit section still completes. */
  signal?: AbortSignal;
}

export interface InstalledSkillRecord {
  /** Config key, e.g. "github.com/org/repo/my-skill" or "my-skill" */
  installKey: string;
  /** Bare skill (or agent) directory name */
  skillId: string;
  /** Real tool id (e.g. "claude-code") — never carries the internal "-agents" state-key suffix. */
  toolId: string;
  /** Whether this record is a skill or a harness agent install. */
  kind: 'skill' | 'agent';
  scope: InstallScope;
  repoRoot?: string;
  sourcePin?: SkillSourcePin;
  /** Best-effort display version: bundle version, artefact version, or repo ref. */
  version: string;
  installedAt: string;
  method: 'symlink' | 'copy';
  /** Resolved flat link name as it appears on disk */
  linkName: string;
}

/** Thrown when a bare id matches more than one installed skill. */
export class AmbiguousIdentifierError extends Error {
  readonly matches: InstalledSkillRecord[];
  constructor(id: string, matches: InstalledSkillRecord[]) {
    const summary = matches
      .map((m) => `  ${m.installKey} (tool: ${m.toolId}, scope: ${m.scope === 'system' ? 'local' : m.scope})`)
      .join('\n');
    super(
      `Ambiguous identifier '${id}'. Matches:\n${summary}\n` +
      `  Use the fully qualified key to disambiguate.`,
    );
    this.matches = matches;
  }
}

export class SkillNotFoundError extends Error {
  constructor(id: string) {
    super(`No installed skill found matching '${id}'.`);
  }
}

/**
 * Enumerate all installed skills across all tools and both scopes.
 * When scopeFilter is set, only that scope's installs are returned.
 */
export async function listInstalled(
  scopeFilter?: InstallScope | 'all',
  opts?: ManageOptions,
): Promise<InstalledSkillRecord[]> {
  const records: InstalledSkillRecord[] = [];

  const includeSystem = !scopeFilter || scopeFilter === 'all' || scopeFilter === 'system';
  const includeRepo = !scopeFilter || scopeFilter === 'all' || scopeFilter === 'repo';

  if (includeSystem) {
    const config = await readConfig();
    for (const [stateKey, toolInstalls] of Object.entries(config.installations)) {
      const { toolId, kind } = splitStateKey(stateKey);
      for (const [key, rec] of Object.entries(toolInstalls)) {
        records.push(toRecord(key, toolId, kind, 'system', rec, undefined));
      }
    }
  }

  if (includeRepo) {
    const repoRoot = opts?.repoRoot ?? await findRepoRoot();
    if (repoRoot) {
      const repoConfig = await readRepoConfig(repoRoot);
      if (repoConfig) {
        for (const [stateKey, toolInstalls] of Object.entries(repoConfig.installations)) {
          const { toolId, kind } = splitStateKey(stateKey);
          for (const [key, rec] of Object.entries(toolInstalls)) {
            records.push(toRecord(key, toolId, kind, 'repo', rec, repoRoot));
          }
        }
      }
    }
  }

  return records;
}

/** Whether a config `installations` key is a harness agent state key (e.g. "claude-code-agents"). */
export function isAgentStateKey(stateKey: string): boolean {
  return stateKey.endsWith(AGENT_STATE_KEY_SUFFIX);
}

/** Agent installs are tracked under a `<tool-id>-agents` state key; split it back apart. */
function splitStateKey(stateKey: string): { toolId: string; kind: 'skill' | 'agent' } {
  if (isAgentStateKey(stateKey)) {
    return { toolId: stateKey.slice(0, -AGENT_STATE_KEY_SUFFIX.length), kind: 'agent' };
  }
  return { toolId: stateKey, kind: 'skill' };
}

function toRecord(
  installKey: string,
  toolId: string,
  kind: 'skill' | 'agent',
  scope: InstallScope,
  rec: {
    bundleVersion?: string;
    sourcePin?: SkillSourcePin;
    installedAt: string;
    method: 'symlink' | 'copy';
    linkName?: string;
  },
  repoRoot: string | undefined,
): InstalledSkillRecord {
  const segments = installKey.split('/');
  const skillId = segments[segments.length - 1]!;
  const version =
    getRecordVersion(rec) || rec.sourcePin?.artefactVersion || rec.sourcePin?.ref || '';
  return {
    installKey,
    skillId,
    toolId,
    kind,
    scope,
    ...(repoRoot ? { repoRoot } : {}),
    ...(rec.sourcePin ? { sourcePin: rec.sourcePin } : {}),
    version,
    installedAt: rec.installedAt,
    method: rec.method,
    linkName: rec.linkName ?? skillId,
  };
}

/**
 * Resolve a bare skill name or fully qualified install key to a single record.
 *
 * Exact installKey match wins; otherwise a bare skillId match is accepted when
 * unambiguous. Ambiguity throws AmbiguousIdentifierError so the caller can
 * present the qualified alternatives instead of guessing.
 *
 * `toolId` narrows the candidates to a single tool. The same skill installed
 * for several tools yields one record per tool — all sharing an installKey —
 * so a caller that already knows which tool it is acting on (e.g. a row picked
 * in the installed list) must pass it, or the lookup is ambiguous by
 * construction.
 */
export async function resolveIdentifier(
  id: string,
  scopeHint?: InstallScope,
  toolId?: string,
  opts?: ManageOptions,
): Promise<InstalledSkillRecord> {
  const candidates = await listInstalled(scopeHint ?? 'all', opts);
  const all = toolId ? candidates.filter((r) => r.toolId === toolId) : candidates;

  const exact = all.filter((r) => r.installKey === id);
  if (exact.length === 1) return exact[0]!;
  if (exact.length > 1) throw new AmbiguousIdentifierError(id, exact);

  const bySkillId = all.filter((r) => r.skillId === id);
  if (bySkillId.length === 1) return bySkillId[0]!;
  if (bySkillId.length > 1) throw new AmbiguousIdentifierError(id, bySkillId);

  throw new SkillNotFoundError(id);
}

/**
 * Re-pull the skill from its pinned source and reinstall.
 */
export async function updateInstalled(
  id: string,
  scopeHint?: InstallScope,
  toolIdHint?: string,
  getAccessToken?: AccessTokenProvider,
  opts?: ManageOptions,
): Promise<InstallResult> {
  const record = await resolveIdentifier(id, scopeHint, toolIdHint, opts);
  const { sourcePin, toolId, scope, repoRoot } = record;
  const snapshot = JSON.stringify(record);
  const beforeInstall = async () => {
    const current = await resolveIdentifier(record.installKey, scope, toolId, { repoRoot });
    if (JSON.stringify(current) !== snapshot) throw new OperationConflictError('The installation changed while its update was being prepared. Reload and retry.');
  };

  if (record.kind === 'agent') {
    throw new Error(
      `Cannot update '${id}': updating installed agents is not yet supported. ` +
        `Remove and reinstall the agent instead.`,
    );
  }

  if (!sourcePin) {
    throw new OperationConflictError(
      `Cannot update '${id}': no source pin recorded. ` +
      `Re-install the skill with the current version of Agent Manager.`,
    );
  }

  if (sourcePin.sourceType === 'repo' && sourcePin.repoUrl) {
    const opResult = await installFromRepo({
      repoUrl: sourcePin.repoUrl,
      ref: sourcePin.ref,
      skillNames: [record.skillId],
      scope,
      toolId,
      repoRoot,
      forceUpdate: true,
      beforeInstall,
      ...(opts?.signal ? { signal: opts.signal } : {}),
    });
    return opResult.result;
  }

  if (sourcePin.sourceType === 'git-clone' && sourcePin.repoUrl) {
    const opResult = await installFromGitClone({
      repoUrl: sourcePin.repoUrl,
      skillNames: [record.skillId],
      scope,
      toolId,
      repoRoot,
      beforeInstall,
    });
    return opResult.result;
  }

  if (sourcePin.sourceType === 'artefact' && sourcePin.artefactUrl) {
    // Deliberately not passing the pinned sha256: an update must accept a
    // republished artefact, re-verifying against the .sha256 sidecar and
    // re-pinning the new hash. The pin guards reproduce-installs, not updates.
    const opResult = await installFromArtefact({
      artefactUrl: sourcePin.artefactUrl,
      scope,
      toolId,
      repoRoot,
      forceUpdate: true,
      beforeInstall,
      ...(opts?.signal ? { signal: opts.signal } : {}),
      bearerToken: await getAccessToken?.(sourcePin.artefactUrl),
    });
    return opResult.result;
  }

  if (sourcePin.sourceType === 'bundle') {
    const pinnedUrl = sourcePin.bundleBaseUrl;
    if (!pinnedUrl) {
      throw new OperationConflictError(
        `Cannot update '${id}': it was installed from a local directory, which has no update source. Reload that directory as a source and reinstall to pick up changes.`,
      );
    }
    // Every pin written since content-root addressing carries the marker, so its
    // absence means the record predates it: the URL is a base the client used to
    // append `/agents/` to, and reproducing that suffix is what keeps the install
    // updatable. Deciding this on the marker rather than on the missing source
    // name matters twice over — a bare-URL install has no source name either but
    // its URL is already a content root, and the update below re-pins through
    // buildSourcePin, so the migrated record comes back marked and is never
    // suffixed a second time.
    const isPreContentRootPin =
      !sourcePin.bundleSourceName && sourcePin.bundleAddressing !== 'content-root';
    const bundleUrl = isPreContentRootPin ? `${pinnedUrl.replace(/\/+$/, '')}/agents` : pinnedUrl;
    const opResult = await installFromBundle({
      bundleUrl,
      ...(sourcePin.bundleSourceName ? { sourceName: sourcePin.bundleSourceName } : {}),
      bearerToken: await getAccessToken?.(bundleUrl),
      skillNames: [record.skillId],
      scope,
      toolId,
      repoRoot,
      forceUpdate: true,
      beforeInstall,
      ...(opts?.signal ? { signal: opts.signal } : {}),
    });
    return opResult.result;
  }

  throw new Error(`Cannot update '${id}': unrecognised source type '${sourcePin.sourceType}'.`);
}

/**
 * Remove the skill link and its install record.
 */
export async function removeInstalled(
  id: string,
  scopeHint?: InstallScope,
  toolIdHint?: string,
  opts?: ManageOptions,
): Promise<UninstallResult> {
  return withMutation(async () => {
    const record = await resolveIdentifier(id, scopeHint, toolIdHint, opts);
    const { installKey, toolId, scope, repoRoot } = record;

    if (record.kind === 'agent') {
      const agentProvisioner = createAgentProvisioner(toolId, scope, repoRoot);
      return agentProvisioner.uninstallAgents([installKey]);
    }

    const provisioner = createSkillProvisioner(toolId, scope, repoRoot);
    return provisioner.uninstall([installKey]);
  });
}

/**
 * Check if any installed agents depend on a given skill.
 * Returns list of agent names that require this skill.
 */
export async function checkSkillDependencies(
  skillName: string,
): Promise<string[]> {
  const all = await listInstalled('all');
  const agents = all.filter(r => r.kind === 'agent');

  const dependentAgents: string[] = [];

  for (const agent of agents) {
    // Read from install record instead of AGENT.md
    try {
      const stateKey = `${agent.toolId}-agents`;
      const config = agent.scope === 'system'
        ? await readConfig()
        : await readRepoConfig(agent.repoRoot ?? '');

      if (!config) continue;

      const toolInstalls = config.installations?.[stateKey];

      if (toolInstalls && toolInstalls[agent.installKey]) {
        const record = toolInstalls[agent.installKey];
        if (record.dependencies && record.dependencies.includes(skillName)) {
          dependentAgents.push(agent.installKey);
        }
      }
    } catch {
      // Config read error - skip
    }
  }

  return dependentAgents;
}
