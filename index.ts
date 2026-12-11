import { ToolLoopAgent, isStepCount, tool } from "ai";
import { z } from "zod";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { execSync } from "node:child_process";

const cwd = resolve(process.argv[2] || process.cwd());

const SAFE_PREFIXES = [
    "ls", "cat", "echo", "pwd", "which", "find",
    "head", "tail", "wc", "git log", "git status", "git diff",
];

interface BashOperations {
    exec(command: string): Promise<{ stdout: string; exitCode: number }>;
}

function createBashTool(operations: BashOperations, safePrefixes: string[]) {
    function isSafe(command: string): boolean {
        return safePrefixes.some((p) => command.trim().startsWith(p));
    }

    return tool({
        description: `Execute a shell command in the working directory.
 
WHEN TO USE: running build commands, installing packages, running tests,
  git operations, directory listings.
 
WHEN NOT TO USE: reading file contents (use read instead).
  Searching for patterns (use grep instead).
 
DO NOT USE FOR: reading files (use read), searching code (use grep).
 
USAGE: command is a single shell string. Commands not in the safe-prefix
  allowlist are blocked and return a clear error message.`,
        inputSchema: z.object({
            command: z.string().describe("Shell command to execute"),
        }),
        execute: async ({ command }) => {
            if (!isSafe(command)) {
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

const bash = createBashTool(localOps, SAFE_PREFIXES);

const agent = new ToolLoopAgent({
    model: "recursive/flint-v1.1",
    instructions: `You are a coding agent.\nWorking directory: ${cwd}`,
    tools: { bash },
    stopWhen: isStepCount(10),
});

const prompt = process.argv.slice(3).join(" ") || "Hello!";
const { text, steps } = await agent.generate({ prompt });
console.log(text);
console.log(`\n(${steps.length} steps)`);