import net from "node:net";
import tls from "node:tls";

export type EmailTransportKind = "none" | "webhook" | "smtp" | "memory";

export interface OutgoingEmailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string | undefined;
  category: "password_reset" | "email_verification" | "test";
}

export interface RecordedEmailMessage extends OutgoingEmailMessage {
  from: string;
  recordedAt: string;
}

export interface EmailTransport {
  readonly kind: EmailTransportKind;
  readonly isConfigured: boolean;
  send(message: OutgoingEmailMessage): Promise<void>;
}

export class EmailTransportUnavailableError extends Error {
  constructor(message = "Email delivery transport is not configured.") {
    super(message);
    this.name = "EmailTransportUnavailableError";
  }
}

const memoryOutbox: RecordedEmailMessage[] = [];

export function getMemoryEmailOutbox(): RecordedEmailMessage[] {
  return [...memoryOutbox];
}

export function resetMemoryEmailOutbox(): void {
  memoryOutbox.length = 0;
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n\0]+/g, " ").trim();
}

function resolveSenderAddress(): string {
  return sanitizeHeaderValue(process.env["MEETSHIELD_EMAIL_FROM"]?.trim() || "no-reply@localhost");
}

function resolveSenderHeader(address: string): string {
  const displayName = sanitizeHeaderValue(process.env["MEETSHIELD_EMAIL_FROM_NAME"] ?? "");
  if (!displayName) return `<${address}>`;
  const escaped = displayName.replace(/["\\]/g, "");
  return `"${escaped}" <${address}>`;
}

function resolveTransportKind(): EmailTransportKind {
  const raw = process.env["MEETSHIELD_EMAIL_TRANSPORT"]?.trim().toLowerCase() ?? "none";
  if (raw === "webhook" || raw === "smtp" || raw === "memory") return raw;
  return "none";
}

export function isEmailTransportConfigured(): boolean {
  const kind = resolveTransportKind();
  if (kind === "memory") {
    return process.env["NODE_ENV"] !== "production";
  }
  if (kind === "webhook") {
    const url = process.env["MEETSHIELD_EMAIL_WEBHOOK_URL"]?.trim() ?? "";
    try {
      const parsed = new URL(url);
      return parsed.protocol === "https:" || parsed.protocol === "http:";
    } catch {
      return false;
    }
  }
  if (kind === "smtp") {
    return Boolean(process.env["MEETSHIELD_SMTP_HOST"]?.trim());
  }
  return false;
}

function readSmtpResponse(socket: net.Socket | tls.TLSSocket): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split(/\r?\n/).filter(Boolean);
      const last = lines.at(-1);
      if (last && /^\d{3} /.test(last)) {
        cleanup();
        resolve(buffer);
      }
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onTimeout = () => {
      cleanup();
      reject(new Error("SMTP response timed out."));
    };
    const cleanup = () => {
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("timeout", onTimeout);
    };
    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("timeout", onTimeout);
  });
}

async function sendSmtpCommand(
  socket: net.Socket | tls.TLSSocket,
  command: string,
  expectedPrefix: readonly string[],
): Promise<string> {
  socket.write(`${command}\r\n`);
  const resp = await readSmtpResponse(socket);
  const code = resp.slice(0, 3);
  if (!expectedPrefix.includes(code)) {
    throw new Error(`SMTP command failed with status ${code}.`);
  }
  return resp;
}

function dotStuffBody(text: string): string {
  return text.replace(/\r?\n/g, "\r\n").replace(/(^|\r\n)\./g, "$1..");
}

async function sendViaSmtp(from: string, message: OutgoingEmailMessage): Promise<void> {
  const host = process.env["MEETSHIELD_SMTP_HOST"]?.trim() ?? "";
  if (!host) {
    throw new EmailTransportUnavailableError("MEETSHIELD_SMTP_HOST is not configured.");
  }
  const port = Number(process.env["MEETSHIELD_SMTP_PORT"] ?? 587);
  const useImplicitTls = process.env["MEETSHIELD_SMTP_SECURE"] === "true" || port === 465;
  const user = process.env["MEETSHIELD_SMTP_USER"]?.trim();
  const pass = process.env["MEETSHIELD_SMTP_PASS"]?.trim();
  const rejectUnauthorized = process.env["MEETSHIELD_SMTP_ALLOW_INSECURE_TLS"] !== "true";

  const toClean = sanitizeHeaderValue(message.to);
  const fromClean = sanitizeHeaderValue(from);
  const subjectClean = sanitizeHeaderValue(message.subject);

  let socket: net.Socket | tls.TLSSocket = useImplicitTls
    ? tls.connect({ host, port, rejectUnauthorized, servername: host })
    : net.connect({ host, port });

  socket.setTimeout(10_000);

  try {
    await new Promise<void>((resolve, reject) => {
      const onConnect = () => {
        socket.off("error", onErr);
        resolve();
      };
      const onErr = (err: Error) => {
        reject(err);
      };
      socket.once(useImplicitTls ? "secureConnect" : "connect", onConnect);
      socket.once("error", onErr);
    });

    const greeting = await readSmtpResponse(socket);
    if (!greeting.startsWith("220")) {
      throw new Error(`SMTP greeting rejected (${greeting.slice(0, 3)}).`);
    }

    const ehlo = await sendSmtpCommand(socket, "EHLO meetshield.local", ["250"]);

    if (!useImplicitTls && /STARTTLS/i.test(ehlo)) {
      await sendSmtpCommand(socket, "STARTTLS", ["220"]);
      socket = tls.connect({ socket, rejectUnauthorized, servername: host });
      socket.setTimeout(10_000);
      await sendSmtpCommand(socket, "EHLO meetshield.local", ["250"]);
    }

    if (user && pass) {
      const authPayload = Buffer.from(`\0${user}\0${pass}`, "utf8").toString("base64");
      await sendSmtpCommand(socket, `AUTH PLAIN ${authPayload}`, ["235"]);
    }

    await sendSmtpCommand(socket, `MAIL FROM:<${fromClean}>`, ["250"]);
    await sendSmtpCommand(socket, `RCPT TO:<${toClean}>`, ["250", "251"]);
    await sendSmtpCommand(socket, "DATA", ["354"]);

    const mimeLines = [
      `From: ${resolveSenderHeader(fromClean)}`,
      `To: <${toClean}>`,
      `Subject: ${subjectClean}`,
      `Date: ${new Date().toUTCString()}`,
      `MIME-Version: 1.0`,
      `Content-Type: text/plain; charset=utf-8`,
      ``,
      dotStuffBody(message.text),
      `.`,
    ].join("\r\n");

    socket.write(`${mimeLines}\r\n`);
    const dataResp = await readSmtpResponse(socket);
    if (!dataResp.startsWith("250")) {
      throw new Error(`SMTP DATA failed with status ${dataResp.slice(0, 3)}.`);
    }
    await sendSmtpCommand(socket, "QUIT", ["221"]).catch(() => undefined);
  } finally {
    socket.destroy();
  }
}

async function sendViaWebhook(from: string, message: OutgoingEmailMessage): Promise<void> {
  const urlStr = process.env["MEETSHIELD_EMAIL_WEBHOOK_URL"]?.trim() ?? "";
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw new EmailTransportUnavailableError("MEETSHIELD_EMAIL_WEBHOOK_URL is invalid.");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new EmailTransportUnavailableError(
      "MEETSHIELD_EMAIL_WEBHOOK_URL must use HTTP or HTTPS.",
    );
  }
  const token = process.env["MEETSHIELD_EMAIL_WEBHOOK_TOKEN"]?.trim();
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) {
    headers["authorization"] = `Bearer ${token}`;
  }
  const res = await fetch(parsed.toString(), {
    method: "POST",
    headers,
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({
      from,
      to: sanitizeHeaderValue(message.to),
      subject: sanitizeHeaderValue(message.subject),
      text: message.text,
      html: message.html,
      category: message.category,
    }),
  });
  if (!res.ok) {
    throw new Error(`Email webhook delivery failed with HTTP ${res.status}.`);
  }
}

export function getEmailTransport(): EmailTransport {
  const kind = resolveTransportKind();
  const from = resolveSenderAddress();

  if (kind === "memory") {
    if (process.env["NODE_ENV"] === "production") {
      return {
        kind: "none",
        isConfigured: false,
        async send() {
          throw new EmailTransportUnavailableError(
            "In-memory email transport is disabled in production.",
          );
        },
      };
    }
    return {
      kind: "memory",
      isConfigured: true,
      async send(message) {
        memoryOutbox.push({
          ...message,
          to: sanitizeHeaderValue(message.to),
          subject: sanitizeHeaderValue(message.subject),
          from,
          recordedAt: new Date().toISOString(),
        });
      },
    };
  }

  if (kind === "webhook" && isEmailTransportConfigured()) {
    return {
      kind: "webhook",
      isConfigured: true,
      send: (message) => sendViaWebhook(from, message),
    };
  }

  if (kind === "smtp" && isEmailTransportConfigured()) {
    return {
      kind: "smtp",
      isConfigured: true,
      send: (message) => sendViaSmtp(from, message),
    };
  }

  return {
    kind: "none",
    isConfigured: false,
    async send() {
      throw new EmailTransportUnavailableError();
    },
  };
}
