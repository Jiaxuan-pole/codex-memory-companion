import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { devNull } from "node:os";
import { resolve } from "node:path";
export function projectId(cwd) {
    const root = realpathSync.native(cwd);
    // The hook's cwd, not Git variables inherited from its launcher, selects the repository.
    const git = spawnSync("git", ["rev-parse", "--git-common-dir"], {
        cwd: root,
        encoding: "utf8",
        windowsHide: true,
        env: {
            ...process.env,
            GIT_DIR: undefined,
            GIT_COMMON_DIR: undefined,
            GIT_WORK_TREE: undefined,
            GIT_CONFIG_GLOBAL: devNull,
            GIT_CONFIG_NOSYSTEM: "1",
        },
    });
    const identity = git.status === 0
        ? realpathSync.native(resolve(root, git.stdout.replace(/\r?\n$/, "")))
        : root;
    return createHash("sha256").update(identity).digest("hex");
}
