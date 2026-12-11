import type { Sandbox } from "./sandbox";
import { tool } from "ai";
import { z } from "zod";
import {resolve} from "node:path";
import {readFileSync} from "node:fs";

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
            const content = await sandbox.readFile(filePath);
            try {
                return content
                    .split("\n")
                    .map((line, i) => `${i + 1}: ${line}`)
                    .join("\n");
            } catch (e: any) {
                return `Error reading "${filePath}": ${e.message}`;
            }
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
            const { stdout } = await sandbox.exec(command);
            return stdout || "(no output)";
        },
    });
}