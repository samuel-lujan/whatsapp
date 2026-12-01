import path from "path";
import fs from "fs";
import { Session } from "./session";
import { HealthResult } from "../types";
import { server } from "../logging";
import { BAILEYS_AUTH_DIR, BOOT_LOAD } from "./constants";

class SessionManager {
    static instance: SessionManager;
    private sessions: Record<string, Session> = {};
    private pendingSessions: Record<string, Promise<Session>> = {};

    constructor() {
        if (SessionManager.instance) {
            return SessionManager.instance;
        }
        SessionManager.instance = this;
    }

    async setup(): Promise<void> {
        const activeSessions = await this.listRegisteredFolders();
        server.log(
            `[v3] Sessões encontradas: ${activeSessions.length > 0 ? activeSessions.join(", ") : "Nenhuma"}`,
        );

        for (const [index, name] of activeSessions.entries()) {
            const rssMb = Math.round(process.memoryUsage().rss / 1024 / 1024);
            if (rssMb > BOOT_LOAD.maxRssMb) {
                server.error(
                    `❌ [v3] Carga interrompida com ${rssMb} MB em uso. Faltaram: ${activeSessions.slice(index).join(", ")}`,
                    "SETUP",
                    "setup",
                    new Error("Memória acima do limite na carga de sessões"),
                );
                return;
            }

            // Uma sessão com erro não pode impedir que as seguintes sejam carregadas
            try {
                await this.loadSession(name);
            } catch (error) {
                server.error(
                    `❌ [v3] Erro ao restaurar sessão ${name}: ${error instanceof Error ? error.message : String(error)}`,
                    "SETUP",
                    "setup",
                    error,
                );
            }
            await this._waitUntilSettled(name);
            server.log(
                `[v3] ${name}: ${this.sessions[name]?.ready ? "conectada" : "ainda não conectou"} ` +
                    `(${index + 1}/${activeSessions.length}, ${Math.round(process.memoryUsage().rss / 1024 / 1024)} MB)`,
            );
            await new Promise((resolve) => setTimeout(resolve, BOOT_LOAD.intervalMs));
        }
    }

    // Espera a sessão conectar ou falhar antes de seguir para a próxima
    private async _waitUntilSettled(name: string): Promise<void> {
        const deadline = Date.now() + BOOT_LOAD.readyTimeoutMs;
        while (Date.now() < deadline) {
            const session = this.sessions[name];
            if (!session || session.ready || !session.connecting) return;
            await new Promise((resolve) => setTimeout(resolve, 500));
        }
    }

    getSessions(): Record<string, Session> {
        return this.sessions;
    }

    async loadSession(name: string): Promise<void> {
        // Substituir uma sessão viva deixaria o socket dela aberto sem dono. Se ela caiu, a própria
        // rotina de reconexão cuida.
        if (this.sessions[name]) {
            server.log(`[v3] Sessão ${name} já está na memória, ignorando`);
            return;
        }

        server.log(`[v3] Restaurando sessão ${name}`);
        const session = new Session(name);
        this.sessions[name] = session;

        try {
            await session.initialize();
        } catch (error) {
            delete this.sessions[name];
            throw error;
        }
    }

    getSession(name: string): Session | null {
        const session = this.sessions[name];
        if (!session) {
            server.log(`[v3] Sessão não encontrada: ${name}`);
            return null;
        }
        return session;
    }

    async createSession(name: string): Promise<Session> {
        const existing = this.sessions[name];
        if (existing) {
            existing.logger.log(`Sessão já existe, reutilizando`, "CREATE");
            return existing;
        }

        const pending = this.pendingSessions[name];
        if (pending) {
            server.log(`[v3] Criação de ${name} já em andamento, aguardando`);
            return pending;
        }

        const createPromise = (async () => {
            const session = new Session(name);
            this.sessions[name] = session;
            try {
                await session.initialize();
                return session;
            } catch (error) {
                delete this.sessions[name];
                throw error;
            }
        })();

        this.pendingSessions[name] = createPromise;

        try {
            return await createPromise;
        } finally {
            delete this.pendingSessions[name];
        }
    }

    // Com `session`, só remove se ainda for a mesma instância: outra com o mesmo nome pode ter
    // sido criada no meio tempo.
    async removeSession(name: string, session?: Session): Promise<void> {
        if (session && this.sessions[name] !== session) return;
        delete this.sessions[name];
    }

    async clearAllSessions(): Promise<void> {
        await Promise.all(Object.keys(this.sessions).map((name) => this.removeSession(name)));
    }

    keys(): string[] {
        return Object.keys(this.sessions);
    }

    async listSessions(): Promise<string[]> {
        return Object.keys(this.sessions);
    }

    async listClientFolders(): Promise<string[]> {
        const authPath = path.resolve(process.cwd(), BAILEYS_AUTH_DIR);
        await fs.promises.mkdir(authPath, { recursive: true });
        const entries = await fs.promises.readdir(authPath, { withFileTypes: true });
        return entries
            .filter((e) => e.isDirectory() && e.name.startsWith("session-"))
            .map((e) => e.name.replace("session-", ""));
    }

    // Só as pastas com aparelho pareado. Carregar as vazias no boot faria cada uma ficar gerando
    // QR Code que ninguém vai ler.
    async listRegisteredFolders(): Promise<string[]> {
        const names = await this.listClientFolders();
        const registered: string[] = [];
        for (const name of names) {
            const file = path.resolve(process.cwd(), BAILEYS_AUTH_DIR, `session-${name}`, "creds.json");
            try {
                const creds = JSON.parse(await fs.promises.readFile(file, "utf8"));
                if (creds.me) registered.push(name);
            } catch {
                // sem creds.json, ou ilegível: precisa de novo QR Code
            }
        }
        return registered;
    }

    async verifySessionHealth(companySlug: string): Promise<HealthResult> {
        const session = this.sessions[companySlug];

        if (!session) {
            return { healthy: false, shouldReconnect: false, reason: "Sessão não existe" };
        }

        if (session.ready && session.sock?.user) {
            return { healthy: true, state: "CONNECTED", info: session.sock.user.id };
        }

        if (session.connecting) {
            return { healthy: false, shouldReconnect: false, reason: "Conectando..." };
        }

        return {
            healthy: false,
            shouldReconnect: true,
            reason: `Estado desconhecido (ready=${session.ready})`,
        };
    }
}

export const sessionManager = new SessionManager();
