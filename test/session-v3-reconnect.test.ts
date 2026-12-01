// Reconexão da v3 contra um servidor falso que recusa toda conexão. Não usa rede nem conta.
// Rodar: node --expose-gc --import tsx --test test/session-v3-reconnect.test.ts
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import v8 from "node:v8";
import { after, before, test } from "node:test";
import * as baileys from "@whiskeysockets/baileys";
import { WebSocketServer } from "ws";
import { BOOT_LOAD, RECONNECT_CONFIG } from "../app/session-v3/constants";
import { Session } from "../app/session-v3/session";
import { safeDestroyClient, waitForQrCode } from "../app/session-v3/service";
import { sessionManager } from "../app/session-v3/sessionManager";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const originalCwd = process.cwd();
const originalFetch = globalThis.fetch;
let tmp: string;
let server: WebSocketServer;
let connections = 0;

function writeCreds(name: string, registered: boolean): string {
    const dir = path.join(tmp, ".baileys_auth", `session-${name}`);
    fs.mkdirSync(dir, { recursive: true });
    const creds = baileys.initAuthCreds();
    if (registered) creds.me = { id: "5500000000000:1@s.whatsapp.net", name: "teste" };
    fs.writeFileSync(path.join(dir, "creds.json"), JSON.stringify(creds, baileys.BufferJSON.replacer));
    return dir;
}

before(async () => {
    server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    server.on("connection", (ws) => {
        connections++;
        ws.close();
    });
    await new Promise((resolve) => server.on("listening", resolve));
    const { port } = server.address() as { port: number };
    (baileys.DEFAULT_CONNECTION_CONFIG as any).waWebSocketUrl = `ws://127.0.0.1:${port}`;
    globalThis.fetch = (async () => {
        throw new Error("sem rede no teste");
    }) as typeof fetch;
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gw-test-"));
    process.chdir(tmp);
    Object.assign(RECONNECT_CONFIG, { initialDelayMs: 20, maxDelayMs: 20, slowDelayMs: 20 });
    Object.assign(BOOT_LOAD, { readyTimeoutMs: 200, intervalMs: 10 });
});

after(async () => {
    for (const session of Object.values(sessionManager.getSessions())) await safeDestroyClient(session);
    server.close();
    globalThis.fetch = originalFetch;
    process.chdir(originalCwd);
    fs.rmSync(tmp, { recursive: true, force: true });
});

test("sessão com credencial segue tentando, na mesma instância e sem acumular", async () => {
    const dir = writeCreds("com-credencial", true);
    const session = await sessionManager.createSession("com-credencial");
    const start = connections;
    await wait(2500);

    assert.ok(connections - start > RECONNECT_CONFIG.maxAttempts, "deveria passar do limite de tentativas");
    assert.equal(sessionManager.getSession("com-credencial"), session);
    assert.ok(fs.existsSync(path.join(dir, "creds.json")), "a credencial não pode ser apagada");
    if (globalThis.gc) {
        globalThis.gc();
        assert.equal((v8 as any).queryObjects(Session, { format: "count" }), 1);
    }
    await safeDestroyClient(session);
    const stopped = connections;
    await wait(300);
    assert.equal(connections, stopped, "sessão destruída não pode reconectar");
});

test("sessão sem credencial para depois do limite de tentativas", async () => {
    await sessionManager.createSession("sem-credencial");
    await wait(2500);
    assert.equal(sessionManager.getSession("sem-credencial"), null);
});

test("destruir a sessão antiga não remove a nova de mesmo nome", async () => {
    writeCreds("trocada", true);
    const old = await sessionManager.createSession("trocada");
    await sessionManager.removeSession("trocada");
    const current = await sessionManager.createSession("trocada");
    await safeDestroyClient(old);
    assert.equal(sessionManager.getSession("trocada"), current);
    await safeDestroyClient(current);
});

test("evento de um socket descartado não apaga a credencial", async () => {
    const dir = writeCreds("descartada", true);
    const session = new Session("descartada");
    await session.initialize();
    const sock = session.sock!;
    session.closeSocket();
    sock.ev.emit("connection.update", {
        connection: "close",
        lastDisconnect: { error: { output: { statusCode: 401 } } as any, date: new Date() },
    });
    await wait(50);
    assert.ok(fs.existsSync(path.join(dir, "creds.json")));
});

test("timeout do QR Code não deixa timer para trás", async () => {
    const timers = () => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
    const initial = timers();
    await assert.rejects(waitForQrCode(new Session("sem-qr"), 30), /Timeout ao gerar QR Code/);
    assert.equal(timers(), initial);
});

test("o boot carrega só as pastas com aparelho pareado", async () => {
    fs.rmSync(path.join(tmp, ".baileys_auth"), { recursive: true, force: true });
    writeCreds("pareada", true);
    writeCreds("nao-pareada", false);
    fs.mkdirSync(path.join(tmp, ".baileys_auth", "session-vazia"), { recursive: true });
    await sessionManager.setup();
    assert.deepEqual(sessionManager.keys(), ["pareada"]);
    await safeDestroyClient(sessionManager.getSession("pareada")!);
});

test("o boot para de carregar com a memória acima do limite", async () => {
    writeCreds("outra", true);
    const { maxRssMb } = BOOT_LOAD;
    Object.assign(BOOT_LOAD, { maxRssMb: 1 });
    await sessionManager.setup();
    Object.assign(BOOT_LOAD, { maxRssMb });
    assert.deepEqual(sessionManager.keys(), []);
});
