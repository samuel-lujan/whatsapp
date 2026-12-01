import { Session, WhatsAppRejectionError } from "./session";
import { raceWithTimeout } from "../utils";
import { Logger, server } from "../logging";
import { sessionManager } from "./sessionManager";
import { markLoadCompleted, registerBootLoad } from "./bootGuard";
import { BAILEYS_AUTH_DIR, QR_TIMEOUT_MS, RECONNECT_CONFIG } from "./constants";
import { MessageData } from "../types";
import path from "path";
import fs from "fs";

export function getSession(name: string): Session | null {
    server.log(`[v3] Obtendo sessão: ${name}`);
    return sessionManager.getSession(name) ?? null;
}

export async function waitForQrCode(session: Session, timeout = QR_TIMEOUT_MS): Promise<void> {
    const logger: Logger = session.logger;
    return new Promise((resolve, reject) => {
        // Todo desfecho precisa parar os dois timers: o intervalo esquecido segurava a sessão
        // inteira na memória para sempre.
        const finish = (error?: Error) => {
            clearTimeout(timeoutId);
            clearInterval(interval);
            error ? reject(error) : resolve();
        };

        const timeoutId = setTimeout(() => {
            logger.log(`Timeout ao aguardar QR Code após ${timeout / 1000}s`, "QR_CODE");
            finish(new Error(`Timeout ao gerar QR Code para ${session.name}. Tente novamente.`));
        }, timeout);

        const interval = setInterval(() => {
            if (session.qrCode || session.ready) {
                logger.log(`QR Code gerado ou cliente conectado`, "QR_CODE");
                finish();
                return;
            }

            if (session.destroying) {
                finish(new Error(`Sessão ${session.name} foi removida durante a espera`));
            }
        }, 1000);
    });
}

export async function safeDestroyClient(session: Session, cleanAuth = false): Promise<void> {
    const tag = "DESTROY";

    if (!session) return;

    if (session.destroying) {
        session.logger.log(`já está sendo destruído, ignorando`, tag);
        return;
    }

    session.destroying = true;

    if (session.reconnectTimer) {
        clearTimeout(session.reconnectTimer);
        session.reconnectTimer = null;
    }

    session.closeSocket();

    if (cleanAuth) {
        const authDir = path.resolve(process.cwd(), BAILEYS_AUTH_DIR, `session-${session.name}`);
        try {
            await fs.promises.rm(authDir, { recursive: true, force: true });
            session.logger.log(`Auth data removido: ${authDir}`, tag);
        } catch (e: any) {
            session.logger.log(`Erro ao remover auth data: ${e.message}`, tag);
        }
    }

    await sessionManager.removeSession(session.name, session);
    session.logger.log(`sessão removida da memória`, tag);
}

export async function deleteSessionByName(name: string): Promise<{ success: boolean; message: string; notFound: boolean }> {
    const session = sessionManager.getSession(name);
    if (session) {
        const result = await deleteSession(session);
        return { ...result, notFound: false };
    }

    const authDir = path.resolve(process.cwd(), BAILEYS_AUTH_DIR, `session-${name}`);
    let dirExists = false;
    try {
        await fs.promises.access(authDir);
        dirExists = true;
    } catch {}

    if (!dirExists) {
        return { success: false, message: `Session with name ${name} not found`, notFound: true };
    }

    try {
        await fs.promises.rm(authDir, { recursive: true, force: true });
        return { success: true, message: `Sessão ${name} limpa (arquivos de auth removidos)`, notFound: false };
    } catch (e: any) {
        return { success: false, message: `Erro ao remover auth data: ${e.message}`, notFound: false };
    }
}

export async function scheduleReconnect(session: Session, reason: string): Promise<void> {
    const tag = "RECONNECT";

    if (!session || session.destroying) return;

    if (session.reconnectTimer) {
        session.logger.log(`reconnect já agendado, ignorando (${reason})`, tag);
        return;
    }

    const { initialDelayMs, maxDelayMs, maxAttempts, backoffMultiplier, slowDelayMs } = RECONNECT_CONFIG;
    const attempt = session.reconnectAttempts;
    const exhausted = attempt >= maxAttempts;

    if (exhausted && !session.registered) {
        session.logger.log(`ninguém leu o QR Code em ${maxAttempts} tentativas, encerrando`, tag);
        await safeDestroyClient(session);
        return;
    }

    if (attempt === maxAttempts) {
        session.logger.error(
            `${maxAttempts} tentativas sem sucesso, seguindo a cada ${slowDelayMs / 60000} min`,
            tag,
            "",
            new Error(`Sessão ${session.name} não reconectou após ${maxAttempts} tentativas (motivo: ${reason})`),
        );
    }

    const base = exhausted
        ? slowDelayMs
        : Math.min(initialDelayMs * Math.pow(backoffMultiplier, attempt), maxDelayMs);
    // Espalha as tentativas para as sessões não baterem todas no mesmo instante
    const delay = Math.round(base * (0.8 + Math.random() * 0.4));

    session.logger.log(
        `tentativa ${attempt + 1}${exhausted ? "" : `/${maxAttempts}`} em ${Math.round(delay / 1000)}s (motivo: ${reason})`,
        tag,
    );
    session.reconnectAttempts = attempt + 1;

    session.reconnectTimer = setTimeout(async () => {
        session.reconnectTimer = null;
        if (session.destroying) return;

        try {
            await session.reconnect();
        } catch (err) {
            session.connecting = false;
            session.logger.log(
                `falha na tentativa de reconnect: ${err instanceof Error ? err.message : String(err)}`,
                tag,
            );
            await scheduleReconnect(session, reason);
        }
    }, delay);
}

export async function createSession(name: string): Promise<Session> {
    const session = await sessionManager.createSession(name);
    server.log(`[v3] Sessões ativas: ${sessionManager.keys().join(", ")}`);
    await waitForQrCode(session, QR_TIMEOUT_MS);
    return session;
}

export async function deleteSession(session: Session): Promise<{ success: boolean; message: string }> {
    const tag = "DELETE";
    let logoutSuccess = false;

    session.logger.log(`Iniciando limpeza da sessão...`, tag);

    if (session.sock) {
        try {
            await raceWithTimeout(session.sock.logout(), 10000, "Timeout no logout");
            logoutSuccess = true;
            session.logger.log(`logout ok`, tag);
        } catch (e: any) {
            session.logger.log(`logout falhou: ${e.message}`, tag);
        }
    }

    const authDir = path.resolve(process.cwd(), BAILEYS_AUTH_DIR, `session-${session.name}`);
    try {
        await fs.promises.rm(authDir, { recursive: true, force: true });
        session.logger.log(`Auth data removido: ${authDir}`, tag);
    } catch (e: any) {
        session.logger.log(`Erro ao remover auth data: ${e.message}`, tag);
    }

    await safeDestroyClient(session);

    return {
        success: true,
        message: logoutSuccess
            ? `Sessão ${session.name} limpa e logout realizado no WhatsApp`
            : `Sessão ${session.name} limpa (logout do WhatsApp pode ter falhado)`,
    };
}

// Boot e GET /v3/sessions/load podem se sobrepor: quem chega depois aguarda a carga em andamento
// em vez de criar um segundo socket para uma sessão que ainda está conectando.
let loadingAll: Promise<void> | null = null;
let healthCheckTimer: NodeJS.Timeout | null = null;

export async function loadAllSessions(): Promise<string[]> {
    if (!loadingAll) {
        loadingAll = sessionManager.setup().finally(() => {
            loadingAll = null;
        });
    }
    await loadingAll;
    _startHealthCheck();
    markLoadCompleted();
    return sessionManager.listSessions();
}

export async function loadSessionsOnBoot(): Promise<void> {
    if (!registerBootLoad()) {
        server.error(
            `❌ [v3] Carga automática de sessões desativada: os últimos boots caíram antes de estabilizar. ` +
                `Verifique nos logs a última "Restaurando sessão" antes do crash e chame GET /v3/sessions/load para reativar.`,
            "BOOT_GUARD",
            "boot",
            new Error("Crash loop na carga de sessões"),
        );
        return;
    }
    await loadAllSessions();
}

function _startHealthCheck(): void {
    if (healthCheckTimer) return;

    const INTERVAL_MS = 3 * 60 * 1000;

    healthCheckTimer = setInterval(async () => {
        const sessions = sessionManager.getSessions();
        const names = Object.keys(sessions);
        if (names.length === 0) return;

        server.log(`[v3] Health check — verificando ${names.length} sessão(ões)`);

        for (const name of names) {
            const session = sessions[name];
            if (!session) continue;

            const isGhost =
                session.sock &&
                !session.ready &&
                !session.connecting &&
                !session.destroying &&
                !session.reconnectTimer;
            const isZombie =
                !session.sock && !session.connecting && !session.destroying && !session.reconnectTimer;

            if (isGhost || isZombie) {
                server.log(
                    `[v3] Health check detectou sessão inativa: ${name} (ghost=${isGhost}, zombie=${isZombie})`,
                );
                await scheduleReconnect(session, "health-check");
            }
        }
    }, INTERVAL_MS);
}

export async function listSessions(): Promise<string[]> {
    return sessionManager.listSessions();
}

export async function clearAllSessions(): Promise<void> {
    return sessionManager.clearAllSessions();
}

export const sendMessageService = async (
    session: Session,
    number: string,
    message: string,
    customName?: string,
) => {
    server.log(`[v3] Enviando para ${session.name} (ready=${session.ready})`);

    try {
        const messageData: MessageData = await session.sendMessage(number, message, customName);
        return { success: true, message: "Mensagem enviada com sucesso", data: messageData };
    } catch (error: any) {
        session.logger.log(`Erro ao enviar: ${error.message}`);

        if (error.status === 400 || error.message.includes("não é um usuário válido")) {
            throw error;
        }

        // 463 = conta restrita: reenviar conta como nova tentativa de contato e agrava a restrição
        if (error instanceof WhatsAppRejectionError && error.code === "463") {
            return {
                success: false,
                message: "Mensagem rejeitada pelo WhatsApp",
                errorMessage: error.message,
                data: null,
            };
        }

        const healthCheck = await sessionManager.verifySessionHealth(session.name);

        if (healthCheck.healthy) {
            session.logger.log(`Conexão saudável. Tentando novamente em 1s...`);
            await new Promise<void>((resolve) => setTimeout(resolve, 1000));

            try {
                const retryData: MessageData = await session.sendMessage(number, message, customName);
                return {
                    success: true,
                    message: "Mensagem enviada com sucesso após retry",
                    data: retryData,
                };
            } catch (retryError: any) {
                session.logger.log(`Falha após retry: ${retryError.message}`);
                return {
                    success: false,
                    message: "Falha ao enviar mensagem após retry",
                    errorMessage: retryError instanceof Error ? retryError.message : String(retryError),
                    data: null,
                };
            }
        }

        await _destroyAndClean(session);
    }
};

const _destroyAndClean = async (session: Session) => {
    session.logger.log(`Envio e retry falharam. Destruindo sessão...`);

    await safeDestroyClient(session);

    const authDir = path.resolve(process.cwd(), BAILEYS_AUTH_DIR, `session-${session.name}`);
    try {
        await fs.promises.rm(authDir, { recursive: true, force: true });
        session.logger.log(`Auth data removido: ${authDir}`);
    } catch (e: any) {
        session.logger.log(`Erro ao limpar auth data: ${e.message}`);
    }

    throw new Error(
        `Falha ao enviar mensagem. Sessão ${session.name} foi encerrada. Acesse POST /v3/session/${session.name} para gerar novo QR Code.`,
    );
};
