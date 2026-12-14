import type { Sandbox } from "./sandbox";
import { createApproval } from "./approval";
import { ToolLoopAgent, isStepCount, tool } from "ai";
import { z } from "zod";

const MAX_READ_LINES = 500;
const MAX_GREP_MATCHES = 50;
const MAX_BASH_CHARS = 5000;

// Wrap a value in single quotes so the shell treats it as one literal argument.
function shellQuote(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function createReadTool(sandbox: Sandbox) {
    return tool({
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
            path: z.string(),
            offset: z.number().optional(),
            limit: z.number().optional(),
        }),
        execute: async ({ path: filePath, offset, limit }) => {
            try {
                const lines = (await sandbox.readFile(filePath)).split("\n");
                const start = Math.max(0, (offset ?? 1) - 1);
                const count = Math.min(limit ?? MAX_READ_LINES, MAX_READ_LINES);
                const slice = lines.slice(start, start + count);
                const body = slice.map((line, i) => `${start + i + 1}: ${line}`).join("\n");
                const remaining = lines.length - (start + slice.length);
                return remaining > 0
                    ? `${body}\n... (${remaining} more lines, use offset to continue)`
                    : body;
            } catch (e: any) {
                return `Error reading "${filePath}": ${e.message}`;
            }
        },
    });
}

export function createGrepTool(sandbox: Sandbox) {
    return tool({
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
            glob: z.string().optional().describe('Optional file name filter, e.g. "*.ts"'),
        }),
        execute: async ({ pattern, path, glob }) => {
            const args = [
                "grep -rnIE -i",
                "--exclude-dir=node_modules --exclude-dir=.git",
                glob ? `--include=${shellQuote(glob)}` : "",
                "-e", shellQuote(pattern),
                "--", shellQuote(path || "."),
            ];
            const { stdout, exitCode } = await sandbox.exec(args.filter(Boolean).join(" "));

            // grep exits 1 when nothing matched and 2 on errors (bad regex, missing path).
            if (exitCode === 1) return `No matches found for "${pattern}".`;
            if (exitCode !== 0) return `Error searching: ${stdout.trim()}`;

            const lines = stdout.trim().split("\n").filter(Boolean);
            const MAX_MATCHES = 50;
            const truncated = lines.length > MAX_MATCHES;
            const result = truncated ? lines.slice(0, MAX_MATCHES) : lines;

            return truncated
                ? result.join("\n") + `\n... (${lines.length} total, showing first ${MAX_MATCHES})`
                : result.join("\n") || "No matches found.";
        },
    });
}

export function createBashTool(
    sandbox: Sandbox,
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

            const { stdout } = await sandbox.exec(command) || "(no output)";
            const cappedStdout =
                stdout.length > MAX_BASH_CHARS
                    ? stdout.slice(-MAX_BASH_CHARS) +
                    `\n... (truncated, showing last ${MAX_BASH_CHARS} chars)`
                    : stdout;

            return cappedStdout;
        },
    });
}

export function createTaskTool(
    sandbox: Sandbox,
    parentTools: { read: any; grep: any },
) {
    return tool({
        description: `Delegate work to a subagent.
Explorer (default): read-only research with a fast model.
Executor: implementation with a stronger model and delegated trust on bash.
 
WHEN TO USE: research across many files (explorer), bulk implementation (executor).
WHEN NOT TO USE: ambiguous requirements (use askUser),
  architectural decisions (the parent decides).`,
        inputSchema: z.object({
            description: z.string().describe("Task instructions for the subagent"),
            subagentType: z
                .enum(["explorer", "executor"])
                .default("explorer")
                .describe("Subagent role"),
        }),
        execute: async ({ description, subagentType }) => {
            if (subagentType === "executor") {
                const executorBash = createBashTool(
                    sandbox,
                    createApproval({
                        mode: "delegated",
                        trust: ["npm test", "npm run build", "npx tsc"],
                    }),
                );

                const executor = new ToolLoopAgent({
                    model: "nvidia/nemotron-3.5-lightning-free",
                    instructions: `You are an executor agent. Follow instructions precisely.
Working directory: ${sandbox.workingDirectory}
Do NOT ask questions. Do NOT explore beyond what's needed. Execute the task.`,
                    tools: {
                        read: parentTools.read,
                        grep: parentTools.grep,
                        bash: executorBash,
                    },
                    stopWhen: isStepCount(15),
                });

                try {
                    const { text, steps } = await executor.generate({ prompt: description });
                    return text
                        ? `[Executor: ${steps.length} steps]\n${text}`
                        : "(no response from executor)";
                } catch (e: any) {
                    return `Executor error: ${e.message}`;
                }
            }

            const explorer = new ToolLoopAgent({
                model: "nvidia/nemotron-3.5-lightning-free",
                instructions: `You are an explorer agent. Investigate and report back concisely.
Working directory: ${sandbox.workingDirectory}`,
                tools: { read: parentTools.read, grep: parentTools.grep },
                stopWhen: isStepCount(5),
            });

            try {
                const { text, steps } = await explorer.generate({ prompt: description });
                return text
                    ? `[Explorer: ${steps.length} steps]\n${text}`
                    : "(no response from explorer)";
            } catch (e: any) {
                return `Explorer error: ${e.message}`;
            }
        },
    });
}