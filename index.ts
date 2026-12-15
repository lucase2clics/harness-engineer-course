import { ToolLoopAgent, isStepCount, pruneMessages } from "ai";
import { resolve, join } from "node:path";
import { readFileSync, existsSync } from "node:fs";
import { buildSystemPrompt } from "./src/system";
import { createLocalSandbox } from "./src/sandbox-local";
import { createJustBashSandbox } from "./src/sandbox-just-bash";
import {createReadTool, createGrepTool, createBashTool, createTaskTool, createAskUserTool} from "./src/tools";
import type { Sandbox, SandboxLifecycle } from "./src/sandbox";
import {addCacheControl} from "./src/cache.ts";
import { createApproval } from "./src/approval";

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
    askUser: createAskUserTool()
};

const toolsWithDelegation = {
    ...tools,
    task: createTaskTool(sandbox, { read: tools.read, grep: tools.grep })
}

const instructions = buildSystemPrompt({
    workingDirectory: cwd,
    sandboxType: sandbox.type,
    toolNames: Object.keys(toolsWithDelegation),
    projectContext,
});

const agent = new ToolLoopAgent({
    model: "recursive/flint-v1.1",
    instructions,
    tools: toolsWithDelegation,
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
