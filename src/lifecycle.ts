import type {SandboxLifecycle} from "./sandbox.ts";

const cloudLifecycle: SandboxLifecycle = {
    afterStart: async (sandbox) => {
        await sandbox.exec('git config user.name "Agent"');
        await sandbox.exec('git config user.email "agent@example.com"');
        await sandbox.exec("npm install");
        await sandbox.exec("cp .env.example .env");
    },
    beforeStop: async (sandbox) => {
        const { stdout } = await sandbox.exec("git status --porcelain");
        if (stdout.trim()) {
            await sandbox.exec('git add -A && git commit -m "WIP: auto-save"');
        }
        if (sandbox.snapshot) {
            await sandbox.snapshot();
        }
    },
    onTimeout: async (sandbox) => {
        console.error("Sandbox timed out, saving state");
        await cloudLifecycle.beforeStop?.(sandbox);
    }
};

