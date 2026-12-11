import { ToolLoopAgent, isStepCount } from "ai";
import { resolve } from "node:path";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { buildSystemPrompt } from "./src/system";
import { createLocalSandbox } from "./src/sandbox-local";
import { createJustBashSandbox } from "./src/sandbox-just-bash";
import { createReadTool, createGrepTool, createBashTool } from "./src/tools";

type ApprovalConfig =
    | { mode: "interactive" }
    | { mode: "background" }
    | { mode: "delegated"; trust: string[] };

const cwd = resolve(process.argv[2] || process.cwd());
const agentsPath = join(cwd, "AGENTS.md");
const projectContext = existsSync(agentsPath)
    ? readFileSync(agentsPath, "utf-8")
    : undefined;

const SAFE_PREFIXES = [
    "ls", "cat", "echo", "pwd", "which", "find",
    "head", "tail", "wc", "git log", "git status", "git diff",
];

const sandboxType = process.env.SANDBOX || "local";
const sandbox =
    sandboxType === "just-bash"
        ? await createJustBashSandbox(cwd)
        : createLocalSandbox(cwd);

console.error(`Sandbox: ${sandbox.type}`);

function createApproval(config: ApprovalConfig) {
    return ({ command }: { command: string }) => {
        if (config.mode === "background") return false;

        if (config.mode === "delegated") {
            return !config.trust.some((p) => command.trim().startsWith(p));
        }

        return !SAFE_PREFIXES.some((p) => command.trim().startsWith(p));
    };
}

const tools = {
    read: createReadTool(sandbox),
    grep: createGrepTool(sandbox),
    bash: createBashTool(sandbox, createApproval({ mode: "interactive" })),
};

const instructions = buildSystemPrompt({
    workingDirectory: cwd,
    sandboxType: "local",
    toolNames: Object.keys(tools),
    projectContext
});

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