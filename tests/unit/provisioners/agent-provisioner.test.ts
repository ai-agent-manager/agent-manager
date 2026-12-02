import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdir, writeFile, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { homedir } from "node:os";
import { ClaudeCodeAgentProvisioner } from "../../../src/provisioners/ClaudeCodeAgentProvisioner.js";
import { CopilotAgentProvisioner } from "../../../src/provisioners/CopilotAgentProvisioner.js";
import { CursorAgentProvisioner } from "../../../src/provisioners/CursorAgentProvisioner.js";
import { recordInstall } from "../../../src/bundle/cache.js";
import { pathExists } from "../../../src/lib/fs.js";
import type { AgentInfo } from "../../../src/bundle/scanner.js";
import type { AgentProvisionerInterface } from "../../../src/provisioners/types.js";

describe("AgentProvisioner", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = join(tmpdir(), `agent-provisioner-test-${Date.now()}`);
    await mkdir(tempDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  describe("checkDependencies", () => {
    let originalHome: { HOME?: string; USERPROFILE?: string };
    let skillsDir: string;

    beforeEach(() => {
      originalHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
      process.env.HOME = tempDir;
      process.env.USERPROFILE = tempDir;
      skillsDir = join(tempDir, ".claude", "skills");
    });

    afterEach(() => {
      process.env.HOME = originalHome.HOME;
      process.env.USERPROFILE = originalHome.USERPROFILE;
    });

    it("returns installed and missing skills", async () => {
      await mkdir(join(skillsDir, "installed-skill"), { recursive: true });

      const result = await new ClaudeCodeAgentProvisioner({ scope: "system" }).checkDependencies({
        bundle: "self",
        skills: ["installed-skill", "missing-skill"],
      });

      expect(result.installed).toContain("installed-skill");
      expect(result.missing).toContain("missing-skill");
    });

    it("returns all missing when no skills installed", async () => {
      const result = await new ClaudeCodeAgentProvisioner({ scope: "system" }).checkDependencies({
        bundle: "self",
        skills: ["skill-a", "skill-b"],
      });

      expect(result.installed).toHaveLength(0);
      expect(result.missing).toEqual(["skill-a", "skill-b"]);
    });

    it("returns all installed when all skills exist", async () => {
      await mkdir(join(skillsDir, "skill-a"), { recursive: true });
      await mkdir(join(skillsDir, "skill-b"), { recursive: true });

      const result = await new ClaudeCodeAgentProvisioner({ scope: "system" }).checkDependencies({
        bundle: "self",
        skills: ["skill-a", "skill-b"],
      });

      expect(result.installed).toEqual(["skill-a", "skill-b"]);
      expect(result.missing).toHaveLength(0);
    });

    it("reports same-named skills agentman did not install as unmanaged", async () => {
      await mkdir(join(skillsDir, "personal"), { recursive: true });
      await mkdir(join(skillsDir, "managed"), { recursive: true });
      await recordInstall("claude-code", "managed", { installedAt: "now", method: "symlink" });

      const result = await new ClaudeCodeAgentProvisioner({ scope: "system" }).checkDependencies({
        bundle: "self",
        skills: ["personal", "managed"],
      });

      expect(result.installed).toEqual(["personal", "managed"]);
      expect(result.unmanaged).toEqual(["personal"]);
    });

    it("reports a differently named folder declaring the dependency's name", async () => {
      await mkdir(join(skillsDir, "my-notes"), { recursive: true });
      await writeFile(join(skillsDir, "my-notes", "SKILL.md"), "---\nname: skill-a\n---\n");

      const result = await new ClaudeCodeAgentProvisioner({ scope: "system" }).checkDependencies({
        bundle: "self",
        skills: ["skill-a"],
      });

      expect(result.unmanaged).toEqual(["skill-a"]);
      expect(result.clashes).toEqual({ "skill-a": ["my-notes"] });
    });

    it("treats a namespaced agentman install as satisfying the dependency", async () => {
      await mkdir(join(skillsDir, "team-skills~skill-a"), { recursive: true });
      await recordInstall("claude-code", "team-skills/skill-a", {
        installedAt: "now",
        method: "symlink",
        linkName: "team-skills~skill-a",
      });

      const result = await new ClaudeCodeAgentProvisioner({ scope: "system" }).checkDependencies({
        bundle: "self",
        skills: ["skill-a"],
      });

      expect(result.installed).toEqual(["skill-a"]);
      expect(result.missing).toHaveLength(0);
      expect(result.unmanaged).toHaveLength(0);
    });
  });

  describe("getInstalled", () => {
    it("returns empty array when no agents installed", async () => {
      const agentsDir = join(tempDir, ".claude", "agents");
      await mkdir(agentsDir, { recursive: true });

      const provisionerWithTempDir = new TestAgentProvisioner(tempDir);
      const installed = await provisionerWithTempDir.getInstalled();

      expect(installed).toHaveLength(0);
    });

    it("returns installed agents with kind discriminator from a flat native file", async () => {
      const agentsDir = join(tempDir, ".claude", "agents");
      await mkdir(agentsDir, { recursive: true });
      await writeFile(join(agentsDir, "test-agent.md"), "---\nname: Test\n---\n");

      const provisionerWithTempDir = new TestAgentProvisioner(tempDir);
      const installed = await provisionerWithTempDir.getInstalled();

      expect(installed.length).toBeGreaterThan(0);
      expect(installed[0].kind).toBe("agent");
      expect(installed[0].name).toBe("test-agent");
      expect(installed[0].path).toBe(join(agentsDir, "test-agent.md"));
      expect(installed[0].tools).toContain("claude-code");
    });

    it("ignores wrong-suffix files, unrelated files, and the obsolete nested layout", async () => {
      const agentsDir = join(tempDir, ".claude", "agents");
      await mkdir(agentsDir, { recursive: true });
      await writeFile(join(agentsDir, "notes.txt"), "not an agent");
      await mkdir(join(agentsDir, "legacy-nested-agent"), { recursive: true });
      await writeFile(join(agentsDir, "legacy-nested-agent", "AGENT.md"), "---\nname: Legacy\n---\n");

      const provisionerWithTempDir = new TestAgentProvisioner(tempDir);
      const installed = await provisionerWithTempDir.getInstalled();

      expect(installed).toHaveLength(0);
    });

    it("strips the .agent.md suffix as one unit for Copilot and ignores bare .md files", async () => {
      const agentsDir = join(tempDir, ".github", "agents");
      await mkdir(agentsDir, { recursive: true });
      await writeFile(join(agentsDir, "test-agent.agent.md"), "---\nname: Test\n---\n");
      await writeFile(join(agentsDir, "bare-md-file.md"), "---\nname: Bare\n---\n");

      const provisionerWithTempDir = new TestCopilotAgentProvisioner(tempDir);
      const installed = await provisionerWithTempDir.getInstalled();

      expect(installed).toHaveLength(1);
      expect(installed[0].name).toBe("test-agent");
      expect(installed[0].path).toBe(join(agentsDir, "test-agent.agent.md"));
    });
  });

  describe("native flat-file install/list/uninstall lifecycle", () => {
    const HARNESSES: Array<{
      label: string;
      Provisioner: new (options: { scope: "repo"; repoRoot: string }) => AgentProvisionerInterface;
      nativeSegments: string[];
      nativeFileName: string;
    }> = [
      { label: "Claude Code", Provisioner: ClaudeCodeAgentProvisioner, nativeSegments: [".claude", "agents"], nativeFileName: "test-agent.md" },
      { label: "Cursor", Provisioner: CursorAgentProvisioner, nativeSegments: [".cursor", "agents"], nativeFileName: "test-agent.md" },
      { label: "GitHub Copilot", Provisioner: CopilotAgentProvisioner, nativeSegments: [".github", "agents"], nativeFileName: "test-agent.agent.md" },
    ];

    async function buildSourcePackage(root: string): Promise<AgentInfo> {
      const dirPath = join(root, "test-agent");
      await mkdir(dirPath, { recursive: true });
      await writeFile(join(dirPath, "AGENT.md"), "---\nname: test-agent\ndescription: shared\n---\nShared body\n");
      for (const toolDir of ["claude-code", "cursor", "github-copilot"]) {
        await mkdir(join(dirPath, toolDir), { recursive: true });
        await writeFile(join(dirPath, toolDir, "AGENT.md"), `---\nname: test-agent\n---\n${toolDir} addition\n`);
        await writeFile(join(dirPath, toolDir, "reference.txt"), `${toolDir} reference`);
      }
      return {
        dirName: "test-agent",
        dirPath,
        agentMdPath: join(dirPath, "AGENT.md"),
        tools: ["claude-code", "cursor", "github-copilot"],
        meta: null,
      };
    }

    it.each(HARNESSES)(
      "installs $label as a native flat file, lists it by logical name, and uninstalls it cleanly",
      async ({ Provisioner, nativeSegments, nativeFileName }) => {
        const source = await buildSourcePackage(tempDir);
        const provisioner = new Provisioner({ scope: "repo", repoRoot: tempDir });

        const installResult = await provisioner.installAgents([source], "1.0.0");

        expect(installResult.errors).toHaveLength(0);
        const nativePath = join(tempDir, ...nativeSegments, nativeFileName);
        expect(installResult.installed[0]?.path).toBe(nativePath);
        expect(await pathExists(nativePath)).toBe(true);

        const content = await readFile(nativePath, "utf8");
        expect(content).toContain("Shared body");
        expect(content).toContain(`${provisioner.id} addition`);

        expect(await pathExists(join(tempDir, ...nativeSegments, "test-agent", "AGENT.md"))).toBe(false);
        expect(await pathExists(join(tempDir, ...nativeSegments, "test-agent"))).toBe(false);

        const siblingPath = join(tempDir, ...nativeSegments, "reference.txt");
        expect(await pathExists(siblingPath)).toBe(true);
        expect(await readFile(siblingPath, "utf8")).toBe(`${provisioner.id} reference`);

        const installed = await provisioner.getInstalled();
        expect(installed).toHaveLength(1);
        expect(installed[0].name).toBe("test-agent");
        expect(installed[0].path).toBe(nativePath);

        const uninstallResult = await provisioner.uninstallAgents(["test-agent"]);

        expect(uninstallResult.errors).toHaveLength(0);
        expect(await pathExists(nativePath)).toBe(false);
        expect(await pathExists(siblingPath)).toBe(false);
        expect(await provisioner.getInstalled()).toHaveLength(0);
      },
    );
  });
});

// Test provisioner that uses a temp directory
class TestAgentProvisioner extends ClaudeCodeAgentProvisioner {
  constructor(private tempDir: string) {
    super({ scope: "system" });
  }

  override getAgentsDir(): string {
    return join(this.tempDir, ".claude", "agents");
  }
}

class TestCopilotAgentProvisioner extends CopilotAgentProvisioner {
  constructor(private tempDir: string) {
    super({ scope: "system" });
  }

  override getAgentsDir(): string {
    return join(this.tempDir, ".github", "agents");
  }
}

describe("CopilotAgentProvisioner", () => {
  it("returns correct id and name", () => {
    const provisioner = new CopilotAgentProvisioner({ scope: "system" });
    expect(provisioner.id).toBe("github-copilot");
    expect(provisioner.name).toBe("GitHub Copilot");
  });

  it("returns correct system agents directory", () => {
    const provisioner = new CopilotAgentProvisioner({ scope: "system" });
    expect(provisioner.getAgentsDir()).toBe(join(homedir(), ".copilot", "agents"));
  });

  it("returns correct repo agents directory", () => {
    const provisioner = new CopilotAgentProvisioner({ scope: "repo", repoRoot: "/project" });
    expect(provisioner.getRepoAgentsDir("/project")).toBe(join("/project", ".github", "agents"));
  });
});

describe("CursorAgentProvisioner", () => {
  it("returns correct id and name", () => {
    const provisioner = new CursorAgentProvisioner({ scope: "system" });
    expect(provisioner.id).toBe("cursor");
    expect(provisioner.name).toBe("Cursor");
  });

  it("returns correct system agents directory", () => {
    const provisioner = new CursorAgentProvisioner({ scope: "system" });
    expect(provisioner.getAgentsDir()).toBe(join(homedir(), ".cursor", "agents"));
  });

  it("returns correct repo agents directory", () => {
    const provisioner = new CursorAgentProvisioner({ scope: "repo", repoRoot: "/project" });
    expect(provisioner.getRepoAgentsDir("/project")).toBe(join("/project", ".cursor", "agents"));
  });
});
