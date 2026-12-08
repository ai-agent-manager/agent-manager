# Agent Manager

![Agent Manager](assets/logo-terminal.png)

Your team has AI skills. This tool makes sure everyone's coding agent actually uses them.

Agent Manager pulls a versioned bundle of skills and Rovo agent configs from a URL you control, then installs them into Claude Code, Devin Desktop (formerly Windsurf), GitHub Copilot, or Cursor — interactively on a laptop, or silently in CI.

📖 **Docs:** [ai-agent-manager.github.io/agent-manager](https://ai-agent-manager.github.io/agent-manager/)

---

## Quick Start

```bash
# Git catalogue — looks for .agents/discovery.json in any repo
npx @ai-agent-manager/cli@latest org/agent-skills
# or: https://github.com/org/agent-skills
# or: git@bitbucket.org:org/agent-skills.git (or other git repo)

# HTTP catalogue — fetches <base>/.well-known/agents/discovery.json
npx @ai-agent-manager/cli@latest https://your-bundle-server.com
```

That's it. It fetches your team's agent discovery document, authenticates (if required), downloads the latest content, and opens an interactive menu.

---

## Why this exists

AI coding tools are only as useful as the skills they're given. Without a distribution mechanism, skills get shared in Slack, go stale, diverge per developer, and never make it into CI.

Agent Manager gives you:

- a single source of truth for your team's agent skills - aggregated, versioned, and deployable anywhere.
- control over which agents and skills the team can install, so every laptop and every CI run uses the same approved set.
- version pinning, upgrade and roll back - providing trust and consistency in the context being used by your teams' agent harness.
- optional analytics/telemetry so you can understand events to help you improve your agents and skills.

---

## Requirements

- Node.js 22+
- An agent harness (Codex, Claude Code, GitHub Copilot, Kiro, OpenCode etc.)

---

## Usage

### Web UI (experimental)

Launch a release containing the web UI with:

```bash
npx -y @ai-agent-manager/cli@latest ui https://skills.example.com
```

It opens your browser and prints a local URL. Each launch generates a new access
token in that URL; keep it private. The browser removes the token from the address
bar and retains it for tab reloads. Omit the source to use saved sources.

| Option | Behavior |
| --- | --- |
| `--no-open` | Print the URL without opening a browser |
| `--port 0` | Choose an available port |
| `--port 19877` | Require that port; without an explicit port, a busy default falls back to an available port |
| `--update` | Force reacquisition of the selected source |

The UI browses and installs skills, manages installed skills, sources and settings,
and supports compatible cached/per-installation versions and sign-in/out. Use a
local bundle directory or an HTTP discovery source; direct Git inputs must be
included in a discovery catalogue for browser use. `ui` cannot be combined with
`--config`.

Use these checkout commands while the feature is unreleased, or to inspect local
changes:

```bash
npm ci
npm ci --prefix web-ui
npm run build:web-ui
npm run preview:ui -- tests/fixtures/valid-bundle --port 0
```

`preview:ui` prints the URL without opening a browser. For live development, use
`npm run dev:ui -- --no-open`. Closing the tab leaves the server running; use
Ctrl-C to drain work and stop it. A second CLI Ctrl-C forces exit and may
interrupt an operation. See [the web UI guide](docs/web-ui.md) for repository scope,
version support, security, development and testing.

### Desktop application (experimental)

The Electron shell reuses the web UI and adds a native repository picker and
macOS/Windows installer builds. See [desktop setup and packaging](docs/desktop.md).
From a built checkout, install with `npm ci --prefix desktop` and launch with
`npm start --prefix desktop`.

### Interactive (recommended for local use)

```bash
npx @ai-agent-manager/cli@latest <source>
```

`<source>` can be a bundle URL, a GitHub repo (`owner/repo` or a full URL), another git remote (`*.git` / `git@…`), or a local directory. HTTP bases fetch `.well-known/agents/discovery.json`; git remotes look for `.agents/discovery.json` in the repo first.

### Headless (recommended for CI)

Skip the menu entirely with a config file:

```bash
npx @ai-agent-manager/cli@latest <source> --config .github/ai-skills.yml
```

The `<source>` can be a **bundle URL**, a **GitHub repo** (`owner/repo` or full URL), **another git remote**, or a **local directory** — agentman detects the type automatically. Published artefacts (`.zip` URLs) are supported as sources within a [discovery document](docs/discovery.md); see [docs/artefact-sources.md](docs/artefact-sources.md) for packaging.

**Config format:**

```yaml
tools: claude-code        # one or more: claude-code | windsurf (Devin Desktop) | github-copilot | cursor | kiro
scope: repo              # repo (default) | system
skills:
  - my-skill-name
agents:                  # optional — harness agents (AGENT.md); dependencies install automatically
  - my-orchestrator
bundle-version: 1.2.0   # optional — bundle sources only, omit to use latest
artefact-sha256: <hex>  # optional — artefact sources only, pins the expected zip hash
existing-skills: keep   # optional — keep | backup | abort; see "Existing skills with the same name"
```

| Field | Required | Description |
|-------|----------|-------------|
| `tools` | Yes | AI coding tool(s) to install skills for |
| `scope` | No | `repo` installs into the current directory; `system` installs to the home directory |
| `skills` | Yes¹ | Names of skills to install (matched by directory name) |
| `agents` | Yes¹ | Names of harness agents to install; their skill dependencies are installed first (see [Agents and skill dependencies](#agents-and-skill-dependencies)) |
| `bundle-version` | No | Bundle sources only — pin to a specific version, or omit to track latest |
| `artefact-sha256` | No | Artefact sources only — expected SHA-256 of the zip; the install fails if the download doesn't match |
| `existing-skills` | No | What to do when a skill name is already taken by a skill agentman didn't install: `keep`, `backup` or `abort` (see [Existing skills with the same name](#existing-skills-with-the-same-name)) |

¹ At least one of `skills` or `agents` is required.

Skill names are matched against the skills resolved from all sources. Use the bare skill id when it's unambiguous. If two sources ship a skill with the same id, use the fully-qualified name instead:

```yaml
skills:
  - github.com/example-org/example-repo/my-skill   # qualified: org + repo + skill id
  - cdn.example.com/my-skill/my-skill               # qualified: host + artefact name + skill id
```

Unknown skill names log a warning and are skipped. Ambiguous bare names (matching skills from more than one source) log an error and cause the run to exit non-zero — use the qualified form to resolve the ambiguity. If no valid skills are found, the tool exits non-zero.

#### Install from a GitHub repository

Point agentman at any GitHub repository — short form or full URL. On startup it probes the remote for `.agents/discovery.json`. When that file exists, the repo is a discovery catalogue. When it does not, agentman installs skills from the repository's `skills/` directory:

```
my-skills-repo/
  skills/
    my-skill/
      SKILL.md
    another-skill/
      SKILL.md
```

```bash
# Short form (same as https://github.com/org/agent-skills):
npx @ai-agent-manager/cli@latest org/agent-skills

# Catalogue hosted in git (discovery document present):
npx @ai-agent-manager/cli@latest https://github.com/org/agent-skills

# Bare skills repo (no discovery document):
npx @ai-agent-manager/cli@latest org/my-skills-repo \
  --config .github/ai-skills.yml
```

An existing local directory named like `owner/repo` still wins over the GitHub shorthand — use `./owner/repo` if you need to be explicit.

For private GitHub repositories (catalogue probe and skill install), set `GITHUB_TOKEN` to a personal access token with repo read access:

```bash
GITHUB_TOKEN=ghp_... npx @ai-agent-manager/cli@latest https://github.com/org/my-skills-repo \
  --config .github/ai-skills.yml
```

To pin to a specific branch, tag, or commit, use the `/tree/<ref>` GitHub URL format:

```bash
npx @ai-agent-manager/cli@latest https://github.com/org/my-skills-repo/tree/v2.0 \
  --config .github/ai-skills.yml
```

**GitHub Actions example:**

```yaml
- name: Install AI skills
  env:
    GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
  run: |
    npx @ai-agent-manager/cli@latest https://github.com/org/my-skills-repo \
      --config .github/ai-skills.yml
```

Other git hosts (Bitbucket, GitLab, …) work as discovery catalogues when you pass a `*.git` or `git@…` remote that contains `.agents/discovery.json`. Those remotes need a local `git` binary; they do not use `GITHUB_TOKEN`.

#### Install from a published artefact (via discovery)

Artefacts (versioned `.zip` skill packages) are consumed through a [discovery document](docs/discovery.md) — you add an `artefact` source entry pointing to the zip URL, and agentman downloads and installs it during discovery resolution. **Artefacts are untrusted third-party packages** — review the source before adding it to your discovery document. Prefer `http` and `git` sources when you can; see [docs/artefact-sources.md](docs/artefact-sources.md) for packaging and publishing.

The version is resolved from the filename (`my-skill-1.2.0.zip`), the URL path, an embedded `manifest.json`, or — as a last resort — the content hash. The resolved version and source URL are pinned in the install record so the exact artefact can be reproduced and tracked later.

Integrity is verified against a `.sha256` sidecar published next to the zip (e.g. `my-skill-1.2.0.zip.sha256`). If no sidecar is found the download proceeds with a warning; if the hash doesn't match, the download is rejected. For an out-of-band pin that doesn't trust the artefact server, set `artefact-sha256` in `ai-skills.yml` — it takes precedence over the sidecar.

Artefact URLs must use `https://`. Plain `http://` is only accepted for localhost (local development against a mock server).

#### Install from a bundle server

```bash
npx @ai-agent-manager/cli@latest https://bundles.example.com \
  --config .github/ai-skills.yml
```

### Authentication

If your bundle server requires authentication, Agent Manager runs an interactive OAuth2/OIDC flow on first use:

1. The TUI displays the provider's login URL and opens it when you press Enter; the web UI presents an explicit sign-in link.
2. After login, a local callback server receives the authorization code.
3. Tokens are stored in the OS keychain when available, otherwise in `~/.agentman/auth/` (`0600`).
4. Before each authenticated API or content download, Agent Manager reloads the store and refreshes the token if it is near expiry (or retries once after an HTTP 401).

For headless/CI installs against an auth-protected discovery source, set a bearer directly and skip the browser flow:

```bash
AGENTMAN_ACCESS_TOKEN=... npx @ai-agent-manager/cli@latest https://your-bundle-server.com \
  --config .github/ai-skills.yml
```

`AGENTMAN_ACCESS_TOKEN` is used as-is (no store lookup or refresh). See [docs/authentication.md](docs/authentication.md) for the full auth flow.

### Force re-download

Bypass the local cache and pull fresh content:

```bash
npx @ai-agent-manager/cli@latest <source> --update
```

### Help

```bash
npx @ai-agent-manager/cli@latest --help
```

---

## Interactive Menu

The TUI's top-level menu has these options:

- **My Projects** -- Shown when you are logged in, `projects.enabled` is `true`, and an API base URL is set (`api.baseUrl` in the discovery document, or `API_BASE_URL`). Lists the projects you can access; from a project you can Search & Install skills or provision Rovo agents, filtered by that project's catalogue allowlists. When `projects.exclusiveSource` is `true`, Search & Install and Bulk Sync are limited to skills/agents permitted by your project memberships (with project names shown on the Search & Install detail row). See [docs/projects.md](docs/projects.md).
- **Search & Install** -- Search a single catalogue of skills and Rovo agents, then act on your choice. Selecting a skill installs it (choose a source, scope, and coding tool); selecting a Rovo agent provisions it in Atlassian Studio. Rovo provisioning runs Playwright-driven browser automation from the command line by default; set `AGENTMAN_CHROME_EXTENSION=1` to also offer the Chrome Extension options, including direct extension installation (see [Feature Flags](#feature-flags)).
- **Maintenance & Updates** -- Bulk-sync a tool's skills (select the complete set for a tool; deselecting uninstalls), manage individual skill versions, manage installed skills (update/remove/inspect), manage cached bundle versions, and update the Agent Manager CLI itself.
- **Manage Sources** -- Install from a source URL: a GitHub repo, an artefact zip, or a bundle URL.
- **Settings & Config** -- Toggle startup update checks and telemetry, persisted to `~/.agentman/config.json`. Environment variables still take precedence.
- **Exit**

### Saved sources

Passing a source once saves it: `agentman <url>` resolves the source as before and also stores it, marking it the **active** source. GitHub `owner/repo` shorthand is stored as the expanded `https://github.com/…` URL (and `/tree/<ref>` pins are kept); other git remotes keep their clone URL so reload still recognises them. A later bare `agentman` (no argument) resolves the active source, so you no longer need to paste the URL every time. Manage the saved list — add, remove, or pick which one is active — from **Manage Sources**. When a bare invocation runs, sources are tried in order (active first); a source that is unreachable is skipped so one dead source never blocks startup. Headless (`--config`) mode is unaffected: it always requires an explicit source argument and never falls back to saved sources, keeping CI runs reproducible.


On startup, if a newer app version or bundle is available, a bordered update panel appears above the menu. Press `U` to update the app, or `B` to pull the latest bundle immediately.

To suppress startup update checks:

```bash
AGENTMAN_DISABLE_STARTUP_UPDATE_CHECKS=1 npx @ai-agent-manager/cli@latest <base-url>
```

Or toggle it from **Settings & Config** in the menu, or set `"startupUpdateChecksDisabled": true` in `~/.agentman/config.json`.

---

## Supported Coding Tools

Skills are installed as symlinks into each tool's native skills directory:

| Tool | System-wide Path | Repo-scoped Path |
|------|-----------------|-----------------|
| Agents (Generic) | `~/.agents/skills/<skill>/` | `<repo>/.agents/skills/<skill>/` |
| Claude Code | `~/.claude/skills/<skill>/` | `<repo>/.claude/skills/<skill>/` |
| Cursor | `~/.cursor/skills/<skill>/` | `<repo>/.cursor/skills/<skill>/` |
| GitHub Copilot | `~/.copilot/skills/<skill>/` | `<repo>/.github/skills/<skill>/` |
| Kiro | `~/.kiro/skills/<skill>/` | `<repo>/.kiro/skills/<skill>/` |
| Devin Desktop (formerly Windsurf) | `~/.codeium/windsurf/skills/<skill>/` | `<repo>/.windsurf/skills/<skill>/` |

The link name depends on the install source:

- **HTTP sources declared in a discovery document** — namespaced by the declared source name: `<source-name>~<skill-id>/` (e.g. `team-skills~my-skill/`). The name, not the URL, is the namespace, so a source that moves or is republished elsewhere keeps the same install identity.
- **Repo and artefact sources** — namespaced: `<source>~<skill-id>/` (e.g. `github.com~example-org~example-repo~my-skill/` or `cdn.example.com~my-skill~my-skill/`). The prefix is derived from the source URL; every boundary — between namespace segments, and between the namespace and the skill id — is joined with `~`, a character the sanitiser never emits, so each `(source, skill-id)` pair maps to exactly one flat link name.
- **Local directory sources** — flat (bare `<skill-id>/`), and out of scope for the no-collision guarantee: same-id skills from two local bundles can still overwrite each other.

> **Windows note:** If symlink creation fails (requires admin rights or Developer Mode), the tool falls back to copying the skill directory instead.

### Agents and skill dependencies

An orchestrator agent declares the skills it needs in its `AGENT.md` frontmatter:

```yaml
dependencies:
  bundle: self        # the bundle the agent came from, or a bundle URL
  skills:
    - code-review
    - write-tests
```

Published bundles carry this in `manifest.json`. For a local directory without a `manifest.json`, the frontmatter is read directly.

When you install the agent, agentman:

1. Works out which dependencies are already installed for the chosen tool. A skill agentman installed earlier counts, whether its link name is bare or namespaced (`<source>~<skill-id>/`).
2. Looks up every missing skill in the dependency source **before installing anything**.
3. Installs the missing skills, then the agent.

**Every dependency is mandatory.** If any dependency can't be found in the source (misspelt, wrong case, or moved out of the library), neither the agent nor any of its dependencies is installed, and the error lists each missing name with a suggestion for likely typos:

```
✗ orch: Required skill(s) not found in bundle https://…: write-tset (did you mean "write-tests"?). Nothing was installed for this agent.
```

When you install several agents at once, an agent with broken dependencies doesn't stop the others.

Library maintainers can catch these problems before publishing with `npm run check:agent-deps` in the skills library. It fails on missing skills, case mismatches, and skill directories without a `SKILL.md`.

### Existing skills with the same name

agentman records every skill it installs. A skill directory with no such record (one you wrote yourself, copied in by hand, or installed with another tool) is never deleted, replaced or duplicated without your say-so.

A skill clashes with an existing one when either of these is true:
- **Same folder.** The install target is already taken. For example, `code-review/` already exists.
- **Same declared name.** A differently named folder's `SKILL.md` declares the same `name:` (exact, case-sensitive match). For example, your `my-reviews/SKILL.md` says `name: code-review`, or you already have a flat `code-review/` and the new install would land at `team-skills~code-review/`. Installing anyway would leave the tool with two skills of the same name.

**When it's an orchestrator's dependency:**

| Choice | TUI option | `existing-skills` | Result |
|--------|-----------|-------------------|--------|
| Keep (default) | *Install, using my existing skills as-is* | `keep` | Your skill is left untouched and the agent uses it. A warning notes that it may differ from the bundled version. |
| Back up and replace | *Install, backing up and replacing my existing skills* | `backup` | Your skill is moved to `~/.agentman/backups/<tool>/<name>-<timestamp>/`, then the bundled version is installed. |
| Skip | *← Back (skip this agent)* | `abort` | Nothing is installed. |

The TUI lists the conflicting skills on the confirm screen before anything happens.

**When you install the skill itself:** agentman refuses by default and tells you which path is in the way. In the TUI you can choose *Back up my existing skill and install*. In headless mode, set `existing-skills: backup`, or `keep` to skip that skill.

Skills that agentman installed itself (for example, an earlier version from the same or another bundle) are reinstalled in place without asking. They are also reused as dependencies without checking which source they came from.

To restore a backup, move it from `~/.agentman/backups/` back into the tool's skills directory.

### Repository-scoped installation

When you run Agent Manager from inside a git repo, the scope selector offers **System-wide** or **This repository**. Repo-scoped installs symlink from the shared bundle cache — the bundle itself isn't copied into the repo.

A `.agentman.json` file is written at the repo root tracking installed skills and their source pins. This is machine-specific runtime state: keep it gitignored and do not commit it. Share a headless install config when the team needs reproducible installation instructions.

---

## How It Works

1. Agent Manager resolves your source: HTTP bases fetch `.well-known/agents/discovery.json`; git remotes look for `.agents/discovery.json` in the repo (GitHub via API, other hosts via a shallow clone).
2. If the server requires authentication, an OAuth2/OIDC flow runs interactively (PKCE, browser-based login).
3. Each source's bundle is downloaded and extracted under `~/.agentman/bundles/sources/<source-name>/<version>/`, so two sources publishing the same version number stay separate. A bundle fetched from a bare URL rather than a declared source still lands in the older `~/.agentman/bundles/<version>/` layout.
4. `~/.agentman/current` points to the active flat-cache version. Named-source caches retain independent identities; the web UI and the TUI’s Manage Skill Versions select their versions per installed skill. See [version support](docs/web-ui.md#versions-and-cache-provenance) for source-specific capabilities.
5. Multiple bundle versions coexist on disk.
6. Installing a skill symlinks the entire skill directory from the cache into the target tool's skills path.
7. Installation state is tracked in `~/.agentman/config.json` (system-wide) or `.agentman.json` (repo-scoped).

---

## Bundle Format

The discovery document at `<base-url>/.well-known/agents/discovery.json` declares skill sources (git repos, HTTP bundles, or artefact zips). Each HTTP source declares a **content root**, and its bundles live at `<content-root>/<version>/bundle.zip`. See [docs/discovery.md](docs/discovery.md) for the discovery document spec and [docs/bundle-format.md](docs/bundle-format.md) for the zip contents.

---

## Examples Folder

The [examples/](examples/) directory contains sample assets used for reference, local testing, and smoke tests.

- `examples/epic-elaboration-agent/` -- Example Rovo agent used by the live test helper script (`scripts/test-rovo-live.ts`).
- `examples/story-build-readiness-agent/` -- Additional example Rovo agent manifest for authoring and testing patterns.
- `examples/git-skill-importer/` -- End-to-end example for git skill discovery; exercised in CI.

Important behaviour:

- These examples are repository-local fixtures. They are not automatically used when you run Agent Manager against a remote bundle URL.
- In normal production usage, Agent Manager pulls agents from the content root each source declares in the discovery document.
- To use local examples directly, run Agent Manager with a local directory source instead of a remote URL.

---

## Telemetry

Agent Manager can send operational usage events when telemetry is configured.
Events include counts, tool/scope, versions and source metadata, but not prompts
or skill contents. Telemetry is automatically disabled in CI. The web UI has a
launch event; its installs/removals do not emit the TUI bulk-sync events.

See [docs/telemetry.md](docs/telemetry.md) for the full event list and instructions to disable or override the endpoint.

---

## Feature Flags

| Variable | Default | Description |
|----------|---------|-------------|
| `AGENTMAN_CHROME_EXTENSION` | off | Expose the Chrome Extension provisioning path under **Rovo Agents**. When off, Playwright CLI automation is used directly. |

```bash
AGENTMAN_CHROME_EXTENSION=1 npx @ai-agent-manager/cli@latest <base-url>
```

---

## Development

```bash
npm ci               # install dependencies
npm run dev -- <url> # run locally against a bundle server
npm run build        # bundle to dist/
npm test             # run tests once
npm run test:watch   # watch mode
npm run typecheck    # type check without emitting
./scripts/docs.sh    # preview the docs site (Docker, http://localhost:8000)
```

For browser development, also install `web-ui/` dependencies. See the
[web UI development guide](docs/web-ui.md#launch-and-development) and
[test setup](tests/e2e/README.md) for builds, component tests and Playwright.
Full documentation lives in [`docs/`](docs/) and is published to
[GitHub Pages](https://ai-agent-manager.github.io/agent-manager/). See
[docs/docs-preview.md](docs/docs-preview.md) for the Docker preview workflow.

### Mock HTTP skills server

Integration tests and local dev can run against a local mock of the agent CDN, backend projects API, and OIDC login using [Imposter](https://docs.imposter.sh):

```bash
cd mocks
imposter up             # starts on http://localhost:8080 (installs oidc-server from .imposter.yaml)
imposter down -a        # stop when done
```

Then run against the mock for a local integration test:

```bash
npm run dev -- http://localhost:8080
```

Log in as `alice` / `password123` (or `bob` / `password456`) when the browser opens. See [mocks/README.md](mocks/README.md) for details.

---

## Publishing

CI publishes automatically on version tags. See [docs/publishing.md](docs/publishing.md) for tag conventions, required secrets, manual publish steps, and beta/prerelease instructions.

---

## Contributing

Bug reports, fixes, and features are all welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for commit conventions, branch naming, and how to get a dev environment running.
