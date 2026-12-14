import { ToolLoopAgent, isStepCount, pruneMessages } from "ai";
import { resolve, join } from "node:path";
import { readFileSync, existsSync } from "node:fs";
import { buildSystemPrompt } from "./src/system";
import { createLocalSandbox } from "./src/sandbox-local";
import { createJustBashSandbox } from "./src/sandbox-just-bash";
import { createReadTool, createGrepTool, createBashTool } from "./src/tools";
import type { Sandbox, SandboxLifecycle } from "./src/sandbox";
import {addCacheControl} from "./src/cache.ts";

type ApprovalConfig =
    | { mode: "interactive" }
    | { mode: "background" }
    | { mode: "delegated"; trust: string[] };

const SAFE_PREFIXES = [
    "ls", "cat", "echo", "pwd", "which", "find",
    "head", "tail", "wc", "git log", "git status", "git diff",
];

function createApproval(config: ApprovalConfig) {
    return ({ command }: { command: string }) => {
        if (config.mode === "background") return false;

        if (config.mode === "delegated") {
            return !config.trust.some((p) => command.trim().startsWith(p));
        }

        return !SAFE_PREFIXES.some((p) => command.trim().startsWith(p));
    };
}

// Pick the backend from the SANDBOX env var (local by default).
async function createSandboxByEnv(dir: string): Promise<Sandbox> {
    const type = process.env.SANDBOX || "local";
    return type === "just-bash"
        ? await createJustBashSandbox(dir)
        : createLocalSandbox(dir);
}

const cwd = resolve(process.argv[2] || process.cwd());
const prompt = process.argv.slice(3).join(" ") || "Hello!";
const agentsPath = join(cwd, "AGENTS.md");
const projectContext = existsSync(agentsPath)
    ? readFileSync(agentsPath, "utf-8")
    : undefined;

// 1. Start the sandbox
const sandbox = await createSandboxByEnv(cwd);
console.error(`Sandbox: ${sandbox.type}`);
const lifecycle: SandboxLifecycle = {};

// 2. Build tools and agent on top of it
const tools = {
    read: createReadTool(sandbox),
    grep: createGrepTool(sandbox),
    bash: createBashTool(sandbox, createApproval({ mode: "interactive" })),
};

const instructions = buildSystemPrompt({
    workingDirectory: cwd,
    sandboxType: sandbox.type,
    toolNames: Object.keys(tools),
    projectContext,
});

const agent = new ToolLoopAgent({
    model: "recursive/flint-v1.1",
    instructions,
    tools,
    stopWhen: isStepCount(10),
    onStepEnd: ({ usage, stepNumber }) => {
        console.error(
            `Step ${stepNumber}: ${usage.inputTokens} input, ${usage.outputTokens} output`,
        );
    },
    prepareStep: ({ messages }) => ({
        messages: addCacheControl(pruneMessages({ messages, toolCalls: "before-last-3-messages" })),
    })
});

// 3. Run the agent inside the lifecycle
await lifecycle.afterStart?.(sandbox);

try {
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
} finally {
    await lifecycle.beforeStop?.(sandbox);
    await sandbox.stop();
}
