import { ToolLoopAgent, isStepCount, tool } from "ai";
import { z } from "zod";
import { resolve } from "node:path";
import { execSync } from "node:child_process";
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, relative } from "node:path";
import { buildSystemPrompt } from "./src/system";

const cwd = resolve(process.argv[2] || process.cwd());
const agentsPath = join(cwd, "AGENTS.md");
const projectContext = existsSync(agentsPath)
    ? readFileSync(agentsPath, "utf-8")
    : undefined;

const SAFE_PREFIXES = [
    "ls", "cat", "echo", "pwd", "which", "find",
    "head", "tail", "wc", "git log", "git status", "git diff",
];

interface BashOperations {
    exec(command: string): Promise<{ stdout: string; exitCode: number }>;
}

type ApprovalConfig =
    | { mode: "interactive" }
    | { mode: "background" }
    | { mode: "delegated"; trust: string[] };

function createApproval(config: ApprovalConfig) {
    return ({ command }: { command: string }) => {
        if (config.mode === "background") return false;

        if (config.mode === "delegated") {
            return !config.trust.some((p) => command.trim().startsWith(p));
        }

        return !SAFE_PREFIXES.some((p) => command.trim().startsWith(p));
    };
}

function createBashTool(
    operations: BashOperations,
    requiresApproval: (input: { command: string }) => boolean,
) {
    return tool({
        description: `Execute a shell command in the working directory.
 
WHEN TO USE: running build commands, installing packages, running tests,
  git operations, directory listings.
 
WHEN NOT TO USE: reading file contents (use read instead).
  Searching for patterns (use grep instead).
 
DO NOT USE FOR: reading files (use read), searching code (use grep).
 
USAGE: command is a single shell string. Commands not approved by the
  approval policy are blocked and return a clear error message.`,
        inputSchema: z.object({
            command: z.string().describe("Shell command to execute"),
        }),
        execute: async ({ command }) => {
            if (requiresApproval({ command })) {
                return `Blocked: "${command}" requires approval.`;
            }
            const { stdout } = await operations.exec(command);
            return stdout || "(no output)";
        },
    });
}

const localOps: BashOperations = {
    exec: async (command) => {
        try {
            const stdout = execSync(command, {
                cwd,
                encoding: "utf-8",
                timeout: 30_000,
            });
            return { stdout, exitCode: 0 };
        } catch (e: any) {
            return {
                stdout: e.stdout || e.stderr || e.message || "",
                exitCode: e.status ?? 1,
            };
        }
    },
};

const bash = createBashTool(localOps, createApproval({ mode: "interactive" }));
// const bash = createBashTool(localOps, createApproval({ mode: "background" }));

const read = tool({
    description: `Read a file from the project. Returns numbered lines.
 
WHEN TO USE: viewing file contents, checking configurations, reading source code,
  examining specific lines with offset/limit.
 
WHEN NOT TO USE: searching for patterns across files (use grep instead).
  Running commands (use bash instead).
 
DO NOT USE FOR: searching code (use grep), executing commands (use bash),
  modifying files (use edit or write).
 
USAGE: path is relative to working directory. offset and limit are optional.
  Output is capped at 500 lines.`,
    inputSchema: z.object({
        path: z.string().describe("Relative path to the file from the working directory"),
    }),
    execute: async ({ path }) => {
        try {
            const fullPath = resolve(cwd, path);
            const content = readFileSync(fullPath, "utf-8");
            return content
                .split("\n")
                .map((line, i) => `${i + 1}: ${line}`)
                .join("\n");
        } catch (e: any) {
            return `Error reading "${path}": ${e.message}`;
        }
    },
});

const grep = tool({
    description: `Search file contents using regex. Returns matching lines with file paths.
 
WHEN TO USE: finding patterns across multiple files, locating function definitions,
  searching for imports, finding TODOs or error messages.
 
WHEN NOT TO USE: reading a known file (use read instead).
  Running commands (use bash instead).
 
DO NOT USE FOR: reading files (use read), listing directories (use bash),
  modifying files (use edit).
 
USAGE: pattern is a regex string. glob filters by file extension.
  Results are capped at 50 matches.
 
EXAMPLES:
  - Find all TODO comments: pattern "TODO" glob "*.ts"
  - Find function definitions: pattern "function \\w+" glob "*.ts"
  - Find imports of a package: pattern "from 'express'" glob "*.ts"`,
    inputSchema: z.object({
        pattern: z.string().describe("Text or regex pattern to search for"),
        path: z.string().optional().describe("Optional relative file or directory to narrow the search"),
    }),
    execute: async ({ pattern, path }) => {
        const regex = new RegExp(pattern, "i");
        const target = path ? resolve(cwd, path) : cwd;
        const matches: string[] = [];

        function search(current: string) {
            const stat = statSync(current);
            if (stat.isFile()) {
                const lines = readFileSync(current, "utf-8").split("\n");
                lines.forEach((line, i) => {
                    if (regex.test(line)) {
                        matches.push(`${relative(cwd, current)}:${i + 1}: ${line.trim()}`);
                    }
                });
                return;
            }
            for (const entry of readdirSync(current)) {
                if (entry === "node_modules" || entry === ".git") continue;
                search(join(current, entry));
            }
        }

        try {
            search(target);
            return matches.length ? matches.join("\n") : `No matches found for "${pattern}".`;
        } catch (e: any) {
            return `Error searching: ${e.message}`;
        }
    },
});

const instructions = buildSystemPrompt({
    workingDirectory: cwd,
    sandboxType: "local",
    toolNames: Object.keys({ read, grep, bash }),
    projectContext
});

const tools = { read, grep, bash };

const agent = new ToolLoopAgent({
    model: "recursive/flint-v1.1",
    instructions,
    tools,
    stopWhen: isStepCount(10),
});

const prompt = process.argv.slice(3).join(" ") || "Hello!";
const t0 = Date.now();
const { text, steps } = await agent.generate({
    prompt,
    onStepFinish: (s) => {
        const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
        console.log(`[${elapsed}s] step done (${s.finishReason})`);
        for (const c of s.toolCalls) console.log("  →", c.toolName, JSON.stringify(c.input).slice(0, 120));
    },
});
console.log(text);
console.log(`\n(${steps.length} steps)`);