import { readFileSync } from "node:fs";
import { runCommand } from "./commands.js";
import { dataHome } from "./home.js";
import { projectId } from "./project.js";
import { Store } from "./store.js";
function main(args) {
    if (!args.length || args[0] === "--help") {
        return [
            "Memory Companion · run from the project directory",
            "  remember [--global] TEXT   save a decision",
            "  list | review | ask TEXT   inspect current memory",
            "  forget ID                  remove one note",
            "  doctor                     show local storage and advisor status",
        ].join("\n");
    }
    const project = projectId(process.cwd());
    const store = new Store(dataHome(), project);
    try {
        if (args[0] === "doctor") {
            const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
            const version = manifest && typeof manifest === "object" && "version" in manifest ? manifest.version : null;
            return JSON.stringify({
                version, runtime: process.version, project, notes: store.list().length, data: dataHome(),
                advisor: process.env.COMPANION_MODEL_URL && process.env.COMPANION_MODEL ? "configured" : "offline",
                hooks: "Review /hooks in Codex; installing the plugin alone does not approve hooks.",
            }, null, 2);
        }
        return runCommand(store, args);
    }
    finally {
        store.close();
    }
}
try {
    console.log(main(process.argv.slice(2)));
}
catch (error) {
    console.error(error instanceof Error ? error.message : "Memory operation failed.");
    process.exitCode = 1;
}
