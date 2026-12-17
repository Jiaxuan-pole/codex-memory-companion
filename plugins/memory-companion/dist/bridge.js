import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, } from "node:fs";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { record } from "./home.js";
const host = "127.0.0.1";
const timeout = 11_000;
function affinity(job) {
    return createHash("sha256").update(JSON.stringify([job.project, job.session])).digest("hex");
}
function modelHash(model) {
    return model === undefined ? undefined : createHash("sha256").update(model).digest("hex");
}
function proof(token, challenge) {
    return createHmac("sha256", token).update(challenge).digest("hex");
}
// Each side waits for a complete line before writing the next frame.
function receive(socket, limit) {
    if (socket.destroyed)
        return Promise.resolve(undefined);
    return new Promise(resolve => {
        const chunks = [];
        let size = 0;
        const closed = () => finish();
        function finish(value) {
            socket.off("data", read);
            socket.off("close", closed);
            resolve(value);
        }
        function read(chunk) {
            size += chunk.length;
            if (size > limit)
                return finish();
            chunks.push(chunk);
            if (chunk.at(-1) === 10)
                finish(Buffer.concat(chunks).toString("utf8").slice(0, -1));
        }
        socket.once("close", closed);
        socket.on("data", read);
    });
}
function isJob(value) {
    return record(value) && typeof value.session === "string" && typeof value.project === "string" &&
        (value.cwd === undefined || typeof value.cwd === "string") &&
        (value.model === undefined || typeof value.model === "string") &&
        (value.turn === undefined || typeof value.turn === "string") &&
        (value.epoch === undefined || typeof value.epoch === "number") &&
        (value.revision === undefined || typeof value.revision === "number") &&
        (value.transcript === undefined || typeof value.transcript === "string") &&
        (value.tool === undefined || typeof value.tool === "string") &&
        (value.before === undefined || typeof value.before === "boolean") &&
        (value.event === "prompt" || value.event === "tool" || value.event === "project") && typeof value.query === "string" &&
        typeof value.capture === "boolean" && Array.isArray(value.notes) &&
        value.notes.every((note) => record(note) && typeof note.id === "string" &&
            typeof note.text === "string" && typeof note.created === "string" &&
            (note.kind === "fact" || note.kind === "rule") && (note.scope === "project" || note.scope === "global") &&
            (note.source === "manual" || note.source === "user" || note.source === "native" || note.source === "agent") &&
            (note.key === undefined || typeof note.key === "string"));
}
export async function startBridge(home, handle, model, projects = true) {
    const tag = modelHash(model);
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const dir = mkdtempSync(join(home, "bridge-"));
    const token = randomBytes(32).toString("hex");
    const sockets = new Set();
    async function serve(socket) {
        const challenge = randomBytes(16).toString("hex");
        socket.write(challenge + "\n");
        const hello = await receive(socket, 100);
        if (!hello || !/^[0-9a-f]{96}$/.test(hello))
            return;
        // Bind the proof to the live endpoint, not just its replaceable descriptor.
        const pair = challenge + hello.slice(0, 32) + (tag ?? "");
        if (!timingSafeEqual(Buffer.from(hello.slice(32)), Buffer.from(proof(token, "hook:" + pair))))
            return;
        socket.write(proof(token, "mcp:" + pair) + "\n");
        const body = await receive(socket, 256 * 1024);
        if (!body)
            return;
        const job = JSON.parse(body);
        if (!isJob(job) || job.model !== tag || (job.event === "project" && !projects))
            return;
        if (model !== undefined)
            job.model = model;
        // A private empty marker pins future short-lived hooks, even if another MCP joins.
        const pin = join(dir, affinity(job));
        if (!existsSync(pin))
            writeFileSync(pin, "", { mode: 0o600 });
        const result = await handle(job);
        if (!socket.destroyed)
            socket.write(JSON.stringify(result) + "\n");
    }
    const server = createServer(socket => {
        sockets.add(socket);
        const timer = setTimeout(() => socket.destroy(), timeout);
        socket.on("error", () => socket.destroy());
        socket.once("close", () => {
            clearTimeout(timer);
            sockets.delete(socket);
        });
        void serve(socket).then(() => socket.end(), () => socket.destroy());
    });
    async function stop() {
        try {
            if (server.listening) {
                const closed = once(server, "close");
                server.close();
                for (const socket of sockets)
                    socket.destroy();
                await closed;
            }
        }
        finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }
    try {
        server.listen(0, host);
        await once(server, "listening");
        const address = server.address();
        if (!address || typeof address === "string")
            throw new Error("No loopback address");
        writeFileSync(join(dir, "endpoint.json"), JSON.stringify({ port: address.port, token, modelHash: tag, projects }), { mode: 0o600 });
        return stop;
    }
    catch (error) {
        await stop();
        throw error;
    }
}
function endpoints(home, key, tried, tag, project) {
    const found = [];
    if (!existsSync(home))
        return found;
    for (const entry of readdirSync(home, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith("bridge-"))
            continue;
        const dir = join(home, entry.name);
        if (tried.has(dir))
            continue;
        let meta;
        try {
            meta = JSON.parse(readFileSync(join(dir, "endpoint.json"), "utf8"));
        }
        catch (error) {
            // A different MCP may be publishing or removing its descriptor.
            if (error instanceof SyntaxError || (error instanceof Error && "code" in error))
                continue;
            throw error;
        }
        if (!record(meta) || meta.modelHash !== tag || typeof meta.port !== "number" || !Number.isInteger(meta.port) ||
            meta.port < 1 || meta.port > 65535 || typeof meta.token !== "string" ||
            !/^[0-9a-f]{64}$/.test(meta.token))
            continue;
        if (project && meta.projects !== true)
            continue;
        const pinned = existsSync(join(dir, key));
        const score = createHash("sha256").update(key).update(entry.name).digest("hex");
        found.push({ dir, port: meta.port, token: meta.token, order: (pinned ? "0" : "1") + score });
    }
    return found.sort((a, b) => a.order.localeCompare(b.order));
}
// At both the model and IPC boundaries, bind the reply to precisely the input that was sent.
export function readDecision(job, reply) {
    const decision = {};
    if (typeof reply.id === "string" && job.notes.some(note => note.id === reply.id))
        decision.id = reply.id;
    if (job.event !== "prompt" || !job.capture)
        return decision;
    const { classification, quote } = reply;
    if (classification !== "personal" && classification !== "project" && classification !== "none")
        return decision;
    decision.classification = classification;
    if (classification !== "none" && typeof quote === "string" && quote.trim() && job.query.includes(quote)) {
        decision.quote = quote;
    }
    return decision;
}
async function deliver(socket, job, remaining) {
    const timer = setTimeout(() => socket.destroy(), remaining);
    try {
        socket.write(JSON.stringify(job) + "\n");
        const body = await receive(socket, 16 * 1024);
        if (!body)
            return undefined;
        const reply = JSON.parse(body);
        if (!record(reply))
            return;
        if (job.event === "project")
            return reply.accepted === true ? { accepted: true } : undefined;
        const decision = readDecision(job, reply);
        if (Array.isArray(reply.nudges)) {
            const nudges = reply.nudges.flatMap((item) => record(item) &&
                typeof item.path === "string" && typeof item.hint === "string"
                ? [{ path: item.path, hint: item.hint }] : []).slice(0, 2);
            if (nudges.length)
                decision.nudges = nudges;
        }
        return decision;
    }
    catch (error) {
        if (error instanceof SyntaxError)
            return undefined;
        throw error;
    }
    finally {
        clearTimeout(timer);
    }
}
export async function queryBridge(home, job) {
    if (job.model !== undefined && (typeof job.model !== "string" || !job.model.trim()))
        return undefined;
    const tag = modelHash(job.model);
    const key = affinity(job);
    const tried = new Set();
    const start = performance.now();
    const until = start + 300;
    while (performance.now() < until) {
        for (const endpoint of endpoints(home, key, tried, tag, job.event === "project")) {
            const left = until - performance.now();
            if (left <= 0)
                return undefined;
            tried.add(endpoint.dir);
            const socket = createConnection({ host, port: endpoint.port });
            socket.on("error", () => socket.destroy());
            const timer = setTimeout(() => socket.destroy(), Math.min(120, left));
            try {
                const challenge = await receive(socket, 40);
                if (!challenge || !/^[0-9a-f]{32}$/.test(challenge))
                    continue;
                const nonce = randomBytes(16).toString("hex");
                const pair = challenge + nonce + (tag ?? "");
                socket.write(nonce + proof(endpoint.token, "hook:" + pair) + "\n");
                if (await receive(socket, 70) !== proof(endpoint.token, "mcp:" + pair))
                    continue;
                clearTimeout(timer);
                // Only the handshake can fail over. Once submitted, even a lost reply is final.
                return await deliver(socket, tag ? { ...job, model: tag } : job, start + (job.event === "project" ? 1000 : timeout) - performance.now());
            }
            finally {
                clearTimeout(timer);
                socket.destroy();
            }
        }
        const wait = until - performance.now();
        if (wait <= 0)
            return;
        await delay(Math.min(30, wait));
    }
    return undefined;
}
