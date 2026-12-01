import makeWASocket, {
    useMultiFileAuthState,
    fetchLatestBaileysVersion,
    fetchLatestWaWebVersion,
    DisconnectReason,
    WASocket,
    WAVersion,
    WAMessageStatus,
    generateMessageIDV2,
} from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import path from "path";
import fs from "fs";
import qrcode from "qrcode";
import pino from "pino";
import { Logger, server } from "../logging";
import { ContactInfo, MessageData } from "../types";
import {
    BAILEYS_AUTH_DIR,
    CLIENT_OUTDATED_CODE,
    DISCONNECT_REASON_LABELS,
    PERMANENT_DISCONNECT_CODES,
} from "./constants";
import { safeDestroyClient, scheduleReconnect } from "./service";

let _cachedVersion: { version: WAVersion; expiresAt: number } | null = null;

const LIVE_VERSION_TTL_MS = 60 * 60 * 1000;
const FALLBACK_VERSION_TTL_MS = 5 * 60 * 1000;

// A versão vem do próprio WhatsApp Web. fetchLatestBaileysVersion lê uma constante do repositório
// da Baileys, que pode ficar meses atrasada: quando o WhatsApp deixa de aceitá-la, toda conexão
// fecha com 405 e nenhuma sessão volta. Ela fica só como reserva, com cache curto para a versão
// certa ser buscada de novo logo.
async function getWAVersion(): Promise<WAVersion> {
    const now = Date.now();
    if (_cachedVersion && now < _cachedVersion.expiresAt) {
        return _cachedVersion.version;
    }
    const live = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(10_000) });
    const { version } = live.isLatest ? live : await fetchLatestBaileysVersion();
    const ttl = live.isLatest ? LIVE_VERSION_TTL_MS : FALLBACK_VERSION_TTL_MS;
    _cachedVersion = { version, expiresAt: now + ttl };
    server.log(
        `[v3] Versão do WhatsApp Web: ${version.join(".")} (${live.isLatest ? "WhatsApp Web" : "reserva da Baileys"})`,
    );
    return version;
}

const WA_REJECTION_REASONS: Record<string, string> = {
    "463": "conta restrita ou sem token de privacidade para o contato",
    "479": "sessão de criptografia do destinatário obsoleta",
};

export class WhatsAppRejectionError extends Error {
    code: string;

    constructor(code: string) {
        const reason = WA_REJECTION_REASONS[code] ?? "motivo não mapeado";
        super(`WhatsApp rejeitou a mensagem (código ${code}: ${reason})`);
        this.name = "WhatsAppRejectionError";
        this.code = code;
    }
}

export class Session {
    sock: WASocket | null = null;
    name: string;
    qrCode: string | null = null;
    ready: boolean = false;
    connecting: boolean = true;
    destroying: boolean = false;
    // Já tem credencial de um aparelho pareado: reconecta sem precisar de novo QR Code
    registered: boolean = false;
    reconnectAttempts: number = 0;
    reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    lastDisconnectTime: number | null = null;
    lastDisconnectReason: string | null = null;
    logger: Logger;
    hasAi: false = false;
    trackingContacts: ContactInfo[] = [];

    constructor(name: string) {
        this.name = name;
        this.logger = new Logger(name);
    }

    async initialize(): Promise<void> {
        this.connecting = true;
        await this._createSocket();
    }

    // Troca o socket mantendo a mesma Session. Criar uma Session nova a cada tentativa zerava o
    // contador de tentativas e deixava a anterior presa na memória.
    async reconnect(): Promise<void> {
        this.connecting = true;
        this.closeSocket();
        await this._createSocket();
    }

    // Solta o socket antes de fechá-lo: o evento de close que ele emite depois não pode agendar
    // reconexão nem apagar a credencial de uma sessão que já foi trocada.
    closeSocket(): void {
        const sock = this.sock;
        this.sock = null;
        this.ready = false;
        if (!sock) return;
        try {
            Promise.resolve(sock.end(undefined)).catch(() => {});
        } catch (e: any) {
            this.logger.log(`sock.end() falhou: ${e.message}`, "DESTROY");
        }
    }

    private async _createSocket(): Promise<void> {
        const folder = path.resolve(process.cwd(), BAILEYS_AUTH_DIR, `session-${this.name}`);
        await fs.promises.mkdir(folder, { recursive: true });

        const { state, saveCreds } = await useMultiFileAuthState(folder);
        const version = await getWAVersion();

        // A sessão pode ter sido destruída enquanto a credencial e a versão eram carregadas
        if (this.destroying) return;

        this.registered = Boolean(state.creds.me);

        const sock = makeWASocket({
            version,
            auth: state,
            printQRInTerminal: false,
            logger: pino({ level: "warn" }).child({ session: this.name }),
            browser: ["WhatsApp-Lujan", "Chrome", "1.0.0"],
            connectTimeoutMs: 60_000,
            defaultQueryTimeoutMs: 30_000,
            keepAliveIntervalMs: 25_000,
            markOnlineOnConnect: false,
        });

        this.sock = sock;

        // CRÍTICO: persiste auth no disco a cada atualização
        sock.ev.on("creds.update", saveCreds);

        sock.ev.on("connection.update", async (update) => {
            // Evento de um socket que já foi trocado ou descartado
            if (this.sock !== sock) return;

            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                try {
                    this.qrCode = await qrcode.toDataURL(qr);
                    this.logger.log("QR Code gerado", "onQR");
                } catch (e: any) {
                    this.logger.log(`Erro ao gerar QR Code: ${e.message}`, "onQR");
                }
            }

            if (connection === "open") {
                this.ready = true;
                this.connecting = false;
                this.registered = true;
                this.qrCode = null;
                this.reconnectAttempts = 0;
                if (this.reconnectTimer) {
                    clearTimeout(this.reconnectTimer);
                    this.reconnectTimer = null;
                }
                this.logger.log("WhatsApp conectado", "onREADY");
            }

            if (connection === "close") {
                this.ready = false;
                this.connecting = false;
                this.qrCode = null;
                const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;
                this.lastDisconnectTime = Date.now();
                this.lastDisconnectReason = String(statusCode ?? "unknown");

                const reasonLabel = DISCONNECT_REASON_LABELS[statusCode] ?? "desconhecido";
                this.logger.log(
                    `Conexão fechada. Código: ${statusCode ?? "?"} (${reasonLabel})`,
                    "onDISCONNECTED",
                );

                if (statusCode === CLIENT_OUTDATED_CODE) {
                    _cachedVersion = null;
                }

                const isPermanent = PERMANENT_DISCONNECT_CODES.includes(statusCode);

                if (isPermanent) {
                    this.logger.log(
                        `Falha permanente (${statusCode}), destruindo sem reconnect`,
                        "onDISCONNECTED",
                    );
                    await safeDestroyClient(this, true);
                } else {
                    await scheduleReconnect(this, this.lastDisconnectReason);
                }
            }
        });
    }

    async sendMessage(number: string, message: string, customName?: string): Promise<MessageData> {
        if (!this.ready || !this.sock) {
            throw new Error(`Sessão ${this.name} não está pronta`);
        }

        const { jid, originalNumber } = await this._validateNumber(number);

        // ID gerado antes do envio para registrar o listener antes da resposta do servidor chegar
        const messageId = generateMessageIDV2(this.sock.user?.id);
        const sock = this.sock;

        // Aguarda confirmação (status >= 2) ou rejeição do servidor (status ERROR).
        // sendMessage() resolve quando a mensagem é enfileirada localmente, não quando o servidor
        // aceita. Quando o servidor rejeita (ex: 463 conta restrita, 479 sessão de device obsoleta),
        // o Baileys emite messages.update com status ERROR e o código em messageStubParameters.
        const confirmation = new Promise<void>((resolve, reject) => {
            const cleanup = (err?: Error) => {
                clearTimeout(timeout);
                sock.ev.off("messages.update", handler);
                err ? reject(err) : resolve();
            };
            const timeout = setTimeout(() => cleanup(new Error("Timeout aguardando ACK do servidor")), 15_000);
            const handler = (updates: any[]) => {
                for (const u of updates) {
                    if (u.key?.id !== messageId) continue;

                    const status = u.update?.status;
                    if (status === WAMessageStatus.ERROR) {
                        const code = String(u.update?.messageStubParameters?.[0] ?? "desconhecido");
                        cleanup(new WhatsAppRejectionError(code));
                        return;
                    }
                    if ((status ?? 0) >= WAMessageStatus.SERVER_ACK) {
                        cleanup();
                        return;
                    }
                }
            };
            sock.ev.on("messages.update", handler);
        });
        // Evita unhandled rejection caso sendMessage() lance antes de aguardarmos a confirmação
        confirmation.catch(() => {});

        await sock.sendMessage(jid, { text: message }, { messageId });
        await confirmation;

        this.logger.log(`Mensagem enviada para ${jid}`);

        const existing = this.trackingContacts.findIndex((c) => c.number === jid);
        if (existing === -1) {
            this.trackingContacts.push({
                pushname: "Desconhecido",
                chatName: jid,
                number: jid,
                ...(customName ? { customName } : {}),
            });
        } else if (customName) {
            this.trackingContacts[existing].customName = customName;
        }

        return {
            companySlug: this.name,
            number,
            originalNumber,
            chatId: jid,
            content: message,
            timestamp: new Date().toISOString(),
        };
    }

    private async _validateNumber(
        number: string,
    ): Promise<{ jid: string; originalNumber: string }> {
        let clean = number.replace(/\D/g, "");

        if (!clean.startsWith("55")) {
            if (clean.length >= 10) {
                clean = "55" + clean;
            }
        }

        const variations = [clean];

        // Variação com/sem 9º dígito (Brasil)
        if (clean.length === 13 && clean.charAt(4) === "9") {
            variations.push(clean.substring(0, 4) + clean.substring(5));
        } else if (clean.length === 12 && clean.charAt(4) !== "9") {
            variations.push(clean.substring(0, 4) + "9" + clean.substring(4));
        }

        for (const variation of variations) {
            try {
                const [result] = await this.sock!.onWhatsApp(variation);
                if (result?.exists) {
                    return { jid: result.jid, originalNumber: variation };
                }
            } catch (e: any) {
                this.logger.log(`onWhatsApp falhou para ${variation}: ${e.message}`);
            }
        }

        // Fallback: usa número sem confirmação da API
        const fallback = `${clean}@s.whatsapp.net`;
        this.logger.log(`Usando fallback sem confirmação: ${fallback}`);
        return { jid: fallback, originalNumber: clean };
    }

    toJSON() {
        return {
            name: this.name,
            qrCode: this.qrCode,
            ready: this.ready,
            connecting: this.connecting,
            destroying: this.destroying,
            reconnectAttempts: this.reconnectAttempts,
            lastDisconnectTime: this.lastDisconnectTime,
            lastDisconnectReason: this.lastDisconnectReason,
            hasAi: false,
            trackingContacts: this.trackingContacts,
            isPuppeteerOpen: false,
            clientInfo: this.sock?.user
                ? { wid: this.sock.user.id, pushname: this.sock.user.name ?? "" }
                : null,
        };
    }

    getInfo(): string | null {
        return this.sock?.user?.id ?? null;
    }

    getState(): string {
        return this.ready ? "CONNECTED" : "DISCONNECTED";
    }

    getChatsLength(): null {
        return null;
    }
}
