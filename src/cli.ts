import { parseArgs, styleText } from "node:util";
import { APP_DESCRIPTION, APP_VERSION } from "./app-info.js";

export const BANNER = `
${styleText("cyan", ` █████╗  ██████╗ ███████╗███╗   ██╗████████╗`)}
${styleText("cyan", `██╔══██╗██╔════╝ ██╔════╝████╗  ██║╚══██╔══╝`)}
${styleText("cyan", `███████║██║  ███╗█████╗  ██╔██╗ ██║   ██║`)}
${styleText("cyan", `██╔══██║██║   ██║██╔══╝  ██║╚██╗██║   ██║`)}
${styleText("cyan", `██║  ██║╚██████╔╝███████╗██║ ╚████║   ██║`)}
${styleText("cyan", `╚═╝  ╚═╝ ╚═════╝ ╚══════╝╚═╝  ╚═══╝   ╚═╝`)}

${styleText("cyan", `███╗   ███╗ █████╗ ███╗   ██╗ █████╗  ██████╗ ███████╗██████╗`)}
${styleText("cyan", `████╗ ████║██╔══██╗████╗  ██║██╔══██╗██╔════╝ ██╔════╝██╔══██╗`)}
${styleText("cyan", `██╔████╔██║███████║██╔██╗ ██║███████║██║  ███╗█████╗  ██████╔╝`)}
${styleText("cyan", `██║╚██╔╝██║██╔══██║██║╚██╗██║██╔══██║██║   ██║██╔══╝  ██╔══██╗`)}
${styleText("cyan", `██║ ╚═╝ ██║██║  ██║██║ ╚████║██║  ██║╚██████╔╝███████╗██║  ██║`)}
${styleText("cyan", `╚═╝     ╚═╝╚═╝  ╚═╝╚═╝  ╚═══╝╚═╝  ╚═╝ ╚═════╝ ╚══════╝╚═╝  ╚═╝`)}${styleText("cyan", `  v${APP_VERSION}`)}

${styleText("dim", "  Your AI agent skills, sorted.")}
`;

export const HELP_TEXT = `  ${styleText("bold", "Usage")}
    $ agentman <source>
    $ agentman ui [source] [--port 19877] [--no-open] [--update]

  ${styleText("bold", "Arguments")}
    source      Source to install skills from. Accepted formats:
                GitHub short: owner/repo
                GitHub repo:  https://github.com/org/repo[/tree/<ref>]
                Artefact zip: https://cdn.example.com/my-skill-1.2.0.zip
                Bundle URL:   https://bundles.example.com
                Local dir:    ./path/to/local-bundle

  ${styleText("bold", "Options")}
    --update    Force re-download / re-import of the latest bundle
    --config    Path to ai-skills.yml for headless (non-interactive) install
    --version   Show version
    --help      Show this help

  ${styleText("bold", "Web UI")}
    ui          Launch the local web UI in your browser
    --port      Listen on this port (0 selects an available port)
    --no-open   Print the URL without opening a browser

  ${styleText("bold", "Examples")}
    $ agentman https://skills.example.com
    $ agentman https://skills.example.com --update
    $ agentman ./my-agents
    $ agentman /absolute/path/to/agents --update
    $ agentman my-org/my-skills-repo
    $ agentman https://github.com/org/my-skills-repo --config ai-skills.yml
    $ agentman https://github.com/org/my-skills-repo/tree/v2.0 --config ai-skills.yml
    $ agentman https://bundles.example.com --config ai-skills.yml
    $ agentman ./my-local-bundle`;

function printHelp(): void {
    const description = APP_DESCRIPTION ? `\n  ${APP_DESCRIPTION}\n` : "";
    console.log(`${description}\n${HELP_TEXT}\n`);
}

// Strict parseArgs rejects values on boolean options (`--update=true`), leaves
// a following `true`/`false` as a positional, keeps `=` in `-c=path`, and
// throws on a bare trailing `--config`. Rewrite those forms to match meow.
function normalizeCliArgs(argv: string[]): string[] {
    const normalized: string[] = [];

    for (let index = 0; index < argv.length; index++) {
        const arg = argv[index];
        if (arg === undefined) {
            continue;
        }

        if (arg === "--") {
            normalized.push(...argv.slice(index));
            break;
        }

        const shortEquals = /^-c=(.*)$/.exec(arg);
        if (shortEquals) {
            normalized.push("-c", shortEquals[1] ?? "");
            continue;
        }

        if ((arg === "--config" || arg === "-c") && index === argv.length - 1) {
            normalized.push(arg, "");
            continue;
        }

        const boolEquals = /^--(update|open|help|version)=(true|false)$/.exec(arg);
        if (boolEquals) {
            const [, name, val] = boolEquals;
            normalized.push(val === "true" ? `--${name}` : `--no-${name}`);
            continue;
        }

        const next = argv[index + 1];
        const boolFlag = /^--(update|open|help|version)$/.exec(arg);
        if (boolFlag && (next === "true" || next === "false")) {
            const [, name] = boolFlag;
            normalized.push(next === "true" ? `--${name}` : `--no-${name}`);
            index++;
            continue;
        }

        normalized.push(arg);
    }

    return normalized;
}

export function parseCli(argv: string[] = process.argv.slice(2)) {
    let parsed;
    try {
        parsed = parseArgs({
            args: normalizeCliArgs(argv),
            strict: true,
            allowPositionals: true,
            allowNegative: true,
            options: {
                update: { type: "boolean", default: false },
                config: { type: "string", short: "c" },
                port: { type: "string" },
                open: { type: "boolean", default: true },
                help: { type: "boolean" },
                version: { type: "boolean" },
            },
        });
    } catch (error) {
        if (error instanceof Error) {
            console.error(error.message);
            printHelp();
            process.exit(1);
        }
        throw error;
    }

    const { values, positionals } = parsed;

    if (values.help) {
        printHelp();
        process.exit(0);
    }
    if (values.version) {
        console.log(APP_VERSION);
        process.exit(0);
    }

    const command = positionals[0] === "ui" ? "ui" : "tui";
    const source = positionals[command === "ui" ? 1 : 0];
    const portExplicit = argv.some((arg) => arg === "--port" || arg.startsWith("--port="));
    const port =
        values.port === undefined
            ? 19877
            : values.port.trim() !== ""
                ? Number(values.port)
                : Number.NaN;
    const open = values.open ?? true;

    if (command === "ui" && values.config !== undefined) {
        throw new Error(
            "ui cannot be combined with --config. Use agentman <source> --config <file> for headless installation.",
        );
    }
    if (command === "ui" && positionals.length > 2) {
        throw new Error("ui accepts at most one source.");
    }
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error("--port must be an integer between 0 and 65535.");
    }
    if (command !== "ui" && (portExplicit || argv.includes("--no-open") || argv.includes("--open"))) {
        throw new Error("--port and --no-open require the ui command.");
    }

    return {
        command,
        source,
        port,
        portExplicit,
        open,
        forceUpdate: values.update ?? false,
        configPath: values.config || undefined,
        showHelp: printHelp,
    };
}
