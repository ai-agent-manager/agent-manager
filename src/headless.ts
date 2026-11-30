import { readFile } from 'node:fs/promises';
import { parse as parseYaml } from 'yaml';
import { downloadBundle } from './bundle/downloader.js';
import { extractBundle } from './bundle/extractor.js';
import { importLocalBundle } from './bundle/importer.js';
import { scanBundle, type SkillInfo, type AgentInfo } from './bundle/scanner.js';
import { setCurrentBundle } from './bundle/cache.js';
import { resolveSource, type StartupSource } from './bundle/source.js';
import {
  resolveSkillSource,
  isRepoSource,
  isArtefactSource,
  isBundleSource,
  buildSourcePin,
  buildPinForDirectorySource,
  deriveSkillInstallKey,
  type SkillSource,
  type SkillSourcePin,
  type RepoSkillSource,
} from './bundle/skill-source.js';
import { downloadRepoArchive } from './bundle/repo-downloader.js';
import { scanRepoForSkills } from './bundle/repo-scanner.js';
import { downloadArtefact } from './bundle/artefact-downloader.js';
import { scanArtefactForSkills } from './bundle/artefact-scanner.js';
import { DiscoveryError, fetchDiscoveryDocument, resolveDiscoverySkills } from './discovery/index.js';
import { parseGitRemoteInput } from './discovery/git-probe.js';
import type { DiscoveryDocument } from './discovery/types.js';
import { authenticate, type AuthSession } from './auth/index.js';
import { installResolvedAgents } from './operations/install.js';
import {
  isProjectsExclusiveSource,
  listProjects,
  resolveApiBaseUrl,
  type ApiAuth,
} from './api/index.js';
import {
  partitionSkillsByScope,
  resolveCatalogueScope,
} from './catalogue-scope/index.js';
import { applyActiveSourceTelemetry } from './telemetry.js';
import { createSkillProvisioner, formatSupportedSkillToolIds } from './provisioners/registry.js';
import type { InstallScope } from './config/scopes.js';
import type { ExistingSkillPolicy } from './provisioners/types.js';

export interface HeadlessConfig {
  tools: string[];
  scope: InstallScope;
  skills: string[];
  /** Harness agents to install (AGENT.md-based, installed locally) */
  agents: string[];
  bundleVersion?: string;
  /** Expected SHA-256 of the artefact zip — artefact sources only. */
  artefactSha256?: string;
  /**
   * How to treat same-named skills agentman did not install. When unset,
   * requested skills refuse to replace them and agent dependencies reuse them.
   */
  existingSkills?: ExistingSkillPolicy;
}

const EXISTING_SKILL_POLICIES: readonly ExistingSkillPolicy[] = ['keep', 'backup', 'abort'];

export async function parseHeadlessConfig(configPath: string): Promise<HeadlessConfig> {
  const raw = await readFile(configPath, "utf-8");
  const parsed = parseYaml(raw) as Record<string, unknown>;

  // Define 'tools' (string or string array)
  let tools: string[] = [];
  if (parsed.tools && Array.isArray(parsed.tools)) {
    tools = parsed.tools as string[];
  } else if (parsed.tools && typeof parsed.tools === "string") {
    tools = [parsed.tools];
  } else {
    throw new Error(`ai-skills.yml: "tools" is required (${formatSupportedSkillToolIds()})`);
  }

  if (tools.length === 0) {
    throw new Error("ai-skills.yml: at least one tool must be specified");
  }

  // Parse skills (optional if agents is provided)
  const skills = Array.isArray(parsed.skills) ? (parsed.skills as string[]) : [];

  // Parse agents (optional if skills is provided)
  const agents = Array.isArray(parsed.agents) ? (parsed.agents as string[]) : [];

  // Validate that at least one of skills or agents is specified
  if (skills.length === 0 && agents.length === 0) {
    throw new Error(
      'ai-skills.yml: at least one of "skills" or "agents" must be a non-empty list'
    );
  }

  const scope = (parsed.scope as InstallScope) ?? "repo";

  const bundleVersion =
    parsed["bundle-version"] && typeof parsed["bundle-version"] === "string" ? parsed["bundle-version"] : undefined;

  let artefactSha256: string | undefined;
  if (parsed["artefact-sha256"] !== undefined) {
    const value = String(parsed["artefact-sha256"]);
    if (!/^[0-9a-f]{64}$/i.test(value)) {
      throw new Error(
        'ai-skills.yml: "artefact-sha256" must be a 64-character hex SHA-256 string'
      );
    }
    artefactSha256 = value.toLowerCase();
  }

  const existingSkills = parsed["existing-skills"] as ExistingSkillPolicy | undefined;
  if (existingSkills !== undefined && !EXISTING_SKILL_POLICIES.includes(existingSkills)) {
    throw new Error(
      `ai-skills.yml: "existing-skills" must be one of ${EXISTING_SKILL_POLICIES.join(", ")}`
    );
  }

  return {
    tools,
    scope,
    skills,
    agents,
    bundleVersion,
    artefactSha256,
    existingSkills,
  };
}

export interface RunHeadlessOptions {
  /**
   * Startup source already resolved by the CLI entry (e.g. for telemetry).
   * When set, skips a second {@link resolveSource} / git probe for the same input.
   */
  resolvedStartup?: StartupSource;
}

// TODO(#39): wire _forceUpdate into the headless acquisition path so `agentman <url> --update`
// bypasses the cached bundle in extractBundle (src/bundle/extractor.ts:33-37).
// See https://github.com/ai-agent-manager/agent-manager/issues/39
class HeadlessExitError extends Error {}

export async function runHeadless(
  sourceInput: string,
  configPath: string,
  _forceUpdate: boolean,
  options: RunHeadlessOptions = {},
): Promise<void> {
  try {
    const config = await parseHeadlessConfig(configPath);
    const repoRoot = process.cwd();

    console.log(`\n[agentman] Headless install`);
    console.log(`  Config:  ${configPath}`);
    console.log(`  Tools:   ${config.tools.join(", ")}`);
    console.log(`  Scope:   ${config.scope}`);
    if (config.skills.length > 0) {
      console.log(`  Skills:  ${config.skills.join(", ")}`);
    }
    if (config.agents.length > 0) {
      console.log(`  Agents:  ${config.agents.join(", ")}`);
    }
    console.log(`  Bundle version: ${config.bundleVersion ?? "latest"}\n`);

    let allSkills: SkillInfo[];
    let allAgents: AgentInfo[] = [];
    let bundleVersion: string;
    let sourcePin: SkillSourcePin | undefined;

    // Git remotes are probed for a discovery document first (shared with the TUI).
    // Other http(s) URLs still soft-404 into the legacy bare-bundle path.
    let discovery: DiscoveryDocument | undefined;
    let discoveryBaseUrl = '';
    let skillSource: SkillSource | undefined;
    let repoSource: RepoSkillSource | undefined;

    const applyStartup = async (startup: StartupSource): Promise<void> => {
      if (startup.type === 'discovery') {
        discovery = startup.discovery;
        discoveryBaseUrl = startup.baseUrl;
      } else if (startup.type === 'repo') {
        repoSource = startup;
      } else if (startup.type === 'directory') {
        skillSource = await resolveSkillSource(startup.dirPath);
      }
    };

    if (options.resolvedStartup) {
      await applyStartup(options.resolvedStartup);
    } else if (parseGitRemoteInput(sourceInput)) {
      await applyStartup(await resolveSource(sourceInput));
    } else {
      skillSource = await resolveSkillSource(sourceInput);
      if (isBundleSource(skillSource) && skillSource.baseUrl && !skillSource.dirPath) {
        try {
          discovery = await fetchDiscoveryDocument(skillSource.baseUrl);
          discoveryBaseUrl = skillSource.baseUrl;
        } catch (error) {
          if (!(error instanceof DiscoveryError) || error.status !== 404) {
            throw error;
          }
          // No discovery document exists at this origin, so treat it as a legacy bundle.
        }
      }
    }

    // Telemetry mode must respect the active source: once the discovery document
    // is known, point the process-wide client at its telemetry block (env vars
    // still take precedence; CI/non-interactive runs stay disabled).
    if (discovery) {
      applyActiveSourceTelemetry(discovery.telemetry);
    }

    // Handle each source type
    if (discovery) {
      console.log("[agentman] Discovery document found");

      let accessToken: string | undefined;
      let authSession: AuthSession | undefined;

      if (discovery.auth?.required) {
        const envToken = process.env['AGENTMAN_ACCESS_TOKEN'];
        if (envToken) {
          accessToken = envToken;
          console.log('[agentman] Using access token from AGENTMAN_ACCESS_TOKEN');
        } else {
          console.log('[agentman] Attempting cached token authentication...');
          await authenticate(
            discoveryBaseUrl,
            discovery.auth,
            (url) => {
              console.error(`\n[agentman] ERROR: Authentication required. Visit this URL to authorise:`);
              console.error(`  ${url}\n`);
              console.error(`  Or set AGENTMAN_ACCESS_TOKEN environment variable.\n`);
              throw new HeadlessExitError();
            },
          );
          authSession = {
            discoveryBaseUrl,
            auth: discovery.auth,
          };
        }
      }

      console.log(`[agentman] Resolving ${discovery.sources.length} source(s) from discovery document...`);
      const result = await resolveDiscoverySkills(
        discovery,
        accessToken,
        (msg) => console.log(`[agentman] ${msg}`),
        {
          artefactSha256: config.artefactSha256,
          ...(authSession ? { authSession } : {}),
        },
      );

      for (const { source: failedSource, error, isIntegrity } of result.errors) {
        if (isIntegrity) {
          console.error(`[agentman] ERROR: Integrity check failed for '${failedSource.name}': ${error}`);
        } else {
          console.warn(`[agentman] WARNING: Failed to resolve source '${failedSource.name}': ${error}`);
        }
      }

      const hasIntegrityError = result.errors.some((e) => e.isIntegrity);
      if (hasIntegrityError) {
        throw new HeadlessExitError();
      }

      allSkills = result.skills;
      allAgents = result.agents;
      bundleVersion = result.bundleVersion ?? "discovery";

      if (isProjectsExclusiveSource(discovery.projects)) {
        const apiBaseUrl = resolveApiBaseUrl(discovery.api?.baseUrl);
        if (!apiBaseUrl) {
          console.error(
            '\n[agentman] ERROR: projects.exclusiveSource is enabled but no API base URL is configured.\n' +
              '  Set api.baseUrl in the discovery document or API_BASE_URL.\n',
          );
          throw new HeadlessExitError();
        }

        let apiAuth: ApiAuth | undefined;
        if (accessToken) {
          apiAuth = { bearerToken: accessToken };
        } else if (authSession) {
          apiAuth = authSession;
        } else {
          console.error(
            '\n[agentman] ERROR: projects.exclusiveSource requires authentication to resolve project memberships.\n' +
              '  Set AGENTMAN_ACCESS_TOKEN or complete interactive login first.\n',
          );
          throw new HeadlessExitError();
        }

        console.log('[agentman] Loading project memberships (exclusiveSource)...');
        const membershipProjects = await listProjects(apiBaseUrl, apiAuth);
        const catalogueScope = resolveCatalogueScope({
          exclusiveSource: true,
          membershipProjects,
        });
        const { permitted, excluded } = partitionSkillsByScope(allSkills, catalogueScope);
        allSkills = permitted;
        if (excluded.length > 0) {
          console.log(
            `[agentman] Exclusive catalogue: ${permitted.length} skill(s) permitted by project membership ` +
              `(${excluded.length} excluded)`,
          );
        }
      }
    } else if (repoSource || (skillSource && isRepoSource(skillSource))) {
      const repo = repoSource ?? (skillSource as RepoSkillSource);
      console.log(`[agentman] Downloading repository: ${repo.repoUrl}`);
      const token = process.env.GITHUB_TOKEN;
      const { extractDir } = await downloadRepoArchive(repo, { forceUpdate: _forceUpdate, token });

      console.log("[agentman] Scanning for skills...");
      const scanResult = await scanRepoForSkills(extractDir, repo);

      allSkills = scanResult.skills;
      allAgents = scanResult.agents;
      bundleVersion = '';
      sourcePin = buildSourcePin(repo);
    } else if (skillSource && isArtefactSource(skillSource)) {
      // Artefact (.zip) source
      console.log(`[agentman] Downloading artefact: ${skillSource.artefactUrl}`);
      const artefactSource = config.artefactSha256 ? { ...skillSource, sha256: config.artefactSha256 } : skillSource;
      const download = await downloadArtefact(artefactSource, { forceUpdate: _forceUpdate });

      console.log("[agentman] Scanning for skills...");
      const scanResult = await scanArtefactForSkills(download.extractDir, artefactSource);

      allSkills = scanResult.skills;
      bundleVersion = '';
      sourcePin = buildSourcePin({
        ...artefactSource,
        sha256: download.sha256 ?? artefactSource.sha256,
        version: download.version,
      });
    } else if (skillSource && isBundleSource(skillSource)) {
      // Legacy bundle source (URL or directory)
      let bundleDir: string;

      if (skillSource.baseUrl) {
        // HTTP bundle URL
        console.log("[agentman] Downloading bundle...");
        const { zipPath } = await downloadBundle(skillSource.baseUrl, config.bundleVersion);
        console.log("[agentman] Extracting bundle...");
        const result = await extractBundle(zipPath, { contentRoot: skillSource.baseUrl });
        bundleDir = result.bundleDir;
        bundleVersion = result.manifest.version;
        if (result.isNew) {
          await setCurrentBundle(bundleVersion);
        }
        sourcePin = buildSourcePin(skillSource, bundleVersion);
      } else {
        // Local directory bundle
        console.log("[agentman] Importing local bundle...");
        const result = await importLocalBundle(skillSource.dirPath!);
        bundleDir = result.bundleDir;
        bundleVersion = result.manifest.version;
        sourcePin = buildPinForDirectorySource(skillSource.dirPath!, bundleVersion);
      }

      console.log(`[agentman] Bundle version: ${bundleVersion}`);
      const contents = await scanBundle(bundleDir);
      allSkills = contents.skills;
      allAgents = contents.agents;
    } else {
      throw new Error(
        skillSource
          ? `Unknown source type: ${(skillSource as SkillSource).type}`
          : `Unable to resolve source: ${sourceInput}`,
      );
    }

    // Key by qualified identity so same-named skills from different sources both survive.
    // Two distinct sources collapsing onto one identity means a namespace-derivation gap;
    // warn rather than let the Map drop one of them silently.
    const availableSkills = new Map<string, (typeof allSkills)[number]>();
    for (const skill of allSkills) {
      const key = deriveSkillInstallKey(skill);
      const previous = availableSkills.get(key);
      if (previous && previous.dirPath !== skill.dirPath) {
        console.warn(
          `\n[agentman] WARNING: two sources resolved to the same identity '${key}'\n` +
            `  ${previous.dirPath}\n  ${skill.dirPath}\n` +
            `  Only the second will be installed.`,
        );
      }
      availableSkills.set(key, skill);
    }

    // Match requested skills (bare names from config resolved to qualified keys).
    const toInstall = [];
    const notFound = [];
    const ambiguous: string[] = [];

    for (const skillName of config.skills) {
      // The filter covers exact keys (flat installs) and bare names ending a qualified key.
      // Running every request through the same path catches the case where a bare name
      // matches both a flat key and a namespaced key — that must raise ambiguity, not
      // silently pick the flat one.
      const matches = [...availableSkills.keys()].filter(
        (k) => k === skillName || k.endsWith('/' + skillName),
      );
      if (matches.length === 1) {
        toInstall.push(availableSkills.get(matches[0])!);
      } else if (matches.length > 1) {
        console.error(
          `\n[agentman] ERROR: '${skillName}' is ambiguous — it matches multiple sources.\n` +
            `  Use one of these qualified names in the config file instead:\n` +
            matches.map((m) => `  - ${m}`).join('\n'),
        );
        ambiguous.push(skillName);
      } else {
        notFound.push(skillName);
      }
    }

    if (notFound.length > 0) {
      console.warn(`\n[agentman] WARNING: The following skills were not found:`);
      for (const name of notFound) {
        console.warn(`  - ${name}`);
      }
      console.warn(`\n  Available skills: ${[...availableSkills.keys()].join(", ")}`);
    }

    if (notFound.length > 0 || ambiguous.length > 0) {
      console.error("\n[agentman] ERROR: Requested skill set is invalid. Nothing was installed.");
      throw new HeadlessExitError();
    }

    // Match requested agents
    const agentsToInstall: AgentInfo[] = [];
    const agentsNotFound: string[] = [];

    for (const agentName of config.agents) {
      const agent = allAgents.find((a) => a.dirName === agentName);
      if (agent) {
        agentsToInstall.push(agent);
      } else {
        agentsNotFound.push(agentName);
      }
    }

    if (agentsNotFound.length > 0) {
      console.warn(`\n[agentman] WARNING: The following agents were not found:`);
      for (const name of agentsNotFound) {
        console.warn(`  - ${name}`);
      }
      console.warn(`\n  Available agents: ${allAgents.map((a) => a.dirName).join(", ")}`);
      console.error("\n[agentman] ERROR: Requested agent set is invalid. Nothing was installed.");
      throw new HeadlessExitError();
    }

    if (toInstall.length === 0 && agentsToInstall.length === 0) {
      console.error("\n[agentman] ERROR: No valid skills or agents to install. Exiting.");
      throw new HeadlessExitError();
    }

    // Install for each tool in sequence
    let hasErrors = false;

    for (const toolId of config.tools) {
      if (toInstall.length > 0) {
        console.log(`\n[agentman] Installing ${toInstall.length} skill(s) for ${toolId}...`);
        const provisioner = createSkillProvisioner(toolId, config.scope, repoRoot);
        const result = await provisioner.install(toInstall, bundleVersion, sourcePin, {
          existing: config.existingSkills,
        });

        if (result.installed.length > 0) {
          console.log(`[agentman] Installed (${toolId}):`);
          for (const item of result.installed) {
            console.log(`  ✓ ${item.name} (${item.method}) → ${item.path}`);
          }
        }

        for (const warning of result.warnings ?? []) {
          console.warn(`  ⚠ ${warning}`);
        }

        if (result.errors.length > 0) {
          console.error(`[agentman] Errors (${toolId}):`);
          for (const err of result.errors) {
            console.error(`  ✗ ${err.name}: ${err.error}`);
          }
          hasErrors = true;
        }
      }

      // Install agents (with dependency resolution)
      if (agentsToInstall.length > 0) {
        const supportedAgents = agentsToInstall.filter(
          (a) => a.tools.length === 0 || a.tools.includes(toolId),
        );

        if (supportedAgents.length === 0) {
          console.log(`\n[agentman] No agents support ${toolId}, skipping agent install for this tool.`);
          continue;
        }

        console.log(`\n[agentman] Installing ${supportedAgents.length} agent(s) for ${toolId}...`);
        try {
          const result = await installResolvedAgents({
            agents: supportedAgents,
            toolId,
            scope: config.scope,
            repoRoot,
            bundleVersion,
            bundleUrl: sourcePin?.bundleBaseUrl,
            existingSkills: config.existingSkills,
          });

          if (result.installed.length > 0) {
            console.log(`[agentman] Installed agents (${toolId}):`);
            for (const item of result.installed) {
              console.log(`  ✓ ${item.name} (${item.method}) → ${item.path}`);
            }
          }

          for (const warning of result.warnings ?? []) {
            console.warn(`  ⚠ ${warning}`);
          }

          if (result.errors.length > 0) {
            console.error(`[agentman] Agent errors (${toolId}):`);
            for (const err of result.errors) {
              console.error(`  ✗ ${err.name}: ${err.error}`);
            }
            hasErrors = true;
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          console.error(`[agentman] Agent install failed for ${toolId}: ${msg}`);
          hasErrors = true;
        }
      }
    }

    if (hasErrors) {
      throw new HeadlessExitError();
    }

    console.log(`\n[agentman] Done.\n`);
  } catch (error) {
    if (error instanceof HeadlessExitError) process.exit(1);
    throw error;
  }
}
