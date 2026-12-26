import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { performance } from "node:perf_hooks";
import { connect as tlsConnect, type ConnectionOptions, type TLSSocket } from "node:tls";
import { GS_CHAR, FILE_TYPE_NAMES, PUBLIC_CHAT, RS_CHAR } from "./constants.ts";
import type { WiredConfig } from "./config.ts";
import { passwordToken } from "./checksum.ts";
import { encodeCommand, FrameDecoder, parseWireMessage, numField, boolField, clientVersionString, type WireMessage } from "./encoding.ts";
import { WiredError, toErrorMessage } from "./errors.ts";
import { logDebug } from "./log.ts";
import { parsePrivileges, type Privileges } from "./privileges.ts";
import { normalizeRemotePath } from "./remote-path.ts";
import type {
  ChatInfo,
  ClientInfo,
  EventGap,
  EventsOptions,
  EventsResult,
  FileEntry,
  FileStat,
  GroupAccount,
  HubEvent,
  ListResult,
  NewsItem,
  ServerInfo,
  TransferConnection,
  TransferInfo,
  TransferReady,
  TransferRequestOptions,
  UserAccount,
  UserInfo,
} from "./types.ts";

export type ConnectionPhase = "disconnected" | "connecting" | "logging_in" | "syncing" | "ready" | "auth_failed";

interface PendingContext<T> {
  resolve: (value: T) => void;
  reject: (error: Error) => void;
}

interface PendingRequest {
  command: string;
  accept: (msg: WireMessage) => boolean;
  reject: (error: Error) => void;
}

interface PendingHandle<T> {
  promise: Promise<T>;
  reject: (error: Error) => void;
}

interface TransferWaiter {
  path: string;
  normalizedPath: string;
  mode: "get" | "put";
  queuePosition: number;
  cancelled: boolean;
  onQueued?: (position: number) => void;
  resolve: (ready: TransferReady) => void;
  reject: (error: Error) => void;
  promise: Promise<TransferReady>;
}

interface FirstTransferReply {
  ready?: TransferReady;
  waiter?: TransferWaiter;
}

function asWiredError(error: unknown, fallbackCode: string): WiredError {
  if (error instanceof WiredError) return error;
  return new WiredError(fallbackCode, toErrorMessage(error), { cause: error });
}

function cancelledError(): WiredError {
  return new WiredError("CANCELLED", "Operation cancelled");
}

function staleError(): WiredError {
  return new WiredError("CONNECTION_STALE", "Connection attempt was superseded");
}

function parseServerInfo(args: string[]): ServerInfo {
  return {
    appVersion: args[0] ?? "",
    protocolVersion: args[1] ?? "",
    name: args[2] ?? "",
    description: args[3] ?? "",
    startTime: args[4] ?? "",
    filesCount: numField(args[5]),
    filesSize: numField(args[6]),
  };
}

function parseTransferField(raw: string | undefined): TransferInfo[] {
  if (!raw) return [];
  const result: TransferInfo[] = [];
  for (const record of raw.split(GS_CHAR)) {
    if (!record) continue;
    const fields = record.split(RS_CHAR);
    result.push({
      path: fields[0] ?? "",
      transferred: numField(fields[1]),
      size: numField(fields[2]),
      speed: numField(fields[3]),
    });
  }
  return result;
}

function parseFileFields(args: string[], offset: number): FileEntry {
  const type = numField(args[offset + 1]);
  return {
    path: args[offset] ?? "",
    type,
    typeName: FILE_TYPE_NAMES[type] ?? "unknown",
    size: numField(args[offset + 2]),
    created: args[offset + 3] ?? "",
    modified: args[offset + 4] ?? "",
  };
}

function parseTransferReady(args: string[]): TransferReady {
  return {
    path: args[0] ?? "",
    offset: numField(args[1]),
    hash: args[2] ?? "",
  };
}

export class WiredClient {
  readonly config: WiredConfig;
  readonly users = new Map<number, UserInfo>();
  readonly chats = new Map<number, ChatInfo>();
  readonly images = new Map<number, Buffer>();

  privileges?: Privileges;
  serverInfo?: ServerInfo;
  selfUid?: number;

  private socket?: TLSSocket;
  private decoder = new FrameDecoder();
  private state: ConnectionPhase = "disconnected";
  private gen = 0;
  private connecting = false;
  private authenticated = false;
  private wantConnected = false;
  private reconnectAttempt = 0;
  private connectTimer?: ReturnType<typeof setTimeout>;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private keepActiveTimer?: ReturnType<typeof setInterval>;
  private heartbeatInFlight = false;

  private lastError?: string;
  private lastErrorInfo?: { code: string | number; message: string };
  private lastSocketError?: WiredError;

  private queueTail: Promise<void> = Promise.resolve();
  private pending?: PendingRequest;

  private desired: { nick: string; status: string; icon?: number; iconImageBase64?: string };

  private eventSeq = 0;
  private eventLog: HubEvent[] = [];
  private lastDeliveredCursor = 0;
  private changeWaiters = new Set<() => void>();

  private transferWaiters: TransferWaiter[] = [];
  private connectionAbort = new AbortController();

  constructor(config: WiredConfig) {
    this.config = config;
    this.desired = { nick: config.nick, status: config.status };
  }

  get phase(): ConnectionPhase {
    return this.state;
  }

  get isReady(): boolean {
    return this.state === "ready" && this.authenticated && this.socket !== undefined && !this.socket.destroyed;
  }

  start(): void {
    this.wantConnected = true;
    if (this.state === "auth_failed") this.state = "disconnected";
    this.scheduleReconnect(0);
  }

  stop(): void {
    this.wantConnected = false;
    this.clearConnectTimer();
    if (this.socket !== undefined || this.connecting || this.state === "ready" || this.state === "auth_failed") {
      this.finishDisconnect(this.gen, new WiredError("STOPPED", "Client stopped"), false, {
        schedule: false,
        manual: true,
        emit: false,
      });
    }
  }

  async disconnect(): Promise<void> {
    this.wantConnected = false;
    this.reconnectAttempt = 0;
    this.clearConnectTimer();
    this.finishDisconnect(this.gen, new WiredError("MANUAL_DISCONNECT", "Disconnected by request"), false, {
      schedule: false,
      manual: true,
    });
  }

  async reconnect(): Promise<void> {
    this.wantConnected = true;
    this.reconnectAttempt = 0;
    this.clearConnectTimer();
    const active =
      this.socket !== undefined ||
      this.connecting ||
      this.state === "ready" ||
      this.state === "logging_in" ||
      this.state === "syncing";
    if (active) {
      this.finishDisconnect(this.gen, new WiredError("RECONNECT_REQUESTED", "Reconnecting"), false, {
        schedule: false,
        manual: true,
      });
    } else {
      this.state = "disconnected";
      this.notifyChange();
    }
    this.scheduleReconnect(0);
    await this.waitUntilReady(
      this.config.connectTimeoutMs + this.config.loginTimeoutMs + 10000,
    );
  }

  async waitUntilReady(timeoutMs = 15000, signal?: AbortSignal): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (this.isReady) return;
      if (this.state === "auth_failed") {
        throw new WiredError(this.lastErrorInfo?.code ?? "AUTH_FAILED", this.lastError ?? "Authentication failed");
      }
      if (!this.wantConnected) {
        throw new WiredError("NOT_CONNECTED", this.lastError ?? "Client is disconnected");
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new WiredError("NOT_CONNECTED", this.lastError ?? `Not connected (state: ${this.state})`);
      }
      await this.waitForChange(remaining, signal);
    }
  }

  rememberProfile(patch: { nick?: string; status?: string; icon?: number; iconImageBase64?: string }): void {
    if (patch.nick !== undefined) this.desired.nick = patch.nick;
    if (patch.status !== undefined) this.desired.status = patch.status;
    if (patch.icon !== undefined) this.desired.icon = patch.icon;
    if (patch.iconImageBase64 !== undefined) this.desired.iconImageBase64 = patch.iconImageBase64;
  }

  getDesiredProfile(): { nick: string; status: string; icon?: number; hasIconImage: boolean } {
    return {
      nick: this.desired.nick,
      status: this.desired.status,
      ...(this.desired.icon !== undefined ? { icon: this.desired.icon } : {}),
      hasIconImage: this.desired.iconImageBase64 !== undefined,
    };
  }

  private scheduleReconnect(delayMs: number): void {
    if (!this.wantConnected || this.connectTimer) return;
    this.connectTimer = setTimeout(() => {
      this.connectTimer = undefined;
      void this.connectAttempt();
    }, delayMs);
  }

  private clearConnectTimer(): void {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = undefined;
    }
  }

  private stopTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    if (this.keepActiveTimer) {
      clearInterval(this.keepActiveTimer);
      this.keepActiveTimer = undefined;
    }
  }

  private startTimers(): void {
    this.stopTimers();
    if (this.config.heartbeatMs > 0) {
      this.heartbeatTimer = setInterval(() => {
        void this.heartbeat();
      }, this.config.heartbeatMs);
    }
    if (this.config.keepActiveMs > 0) {
      this.keepActiveTimer = setInterval(() => {
        void this.keepActive();
      }, this.config.keepActiveMs);
    }
  }

  private async heartbeat(): Promise<void> {
    if (!this.isReady || this.heartbeatInFlight) return;
    this.heartbeatInFlight = true;
    try {
      const timeout = Math.max(5000, Math.min(15000, this.config.heartbeatMs || 15000));
      await this.ping(timeout);
    } catch (error) {
      logDebug(this.config.debug, "Heartbeat failed", error);
    } finally {
      this.heartbeatInFlight = false;
    }
  }

  private async keepActive(): Promise<void> {
    if (!this.isReady) return;
    try {
      await this.refreshPrivileges(15000);
    } catch (error) {
      logDebug(this.config.debug, "Keep-active command failed", error);
    }
  }

  private backoffDelay(): number {
    const base = Math.min(30000, 1000 * 2 ** Math.max(0, this.reconnectAttempt - 1));
    return Math.round(base * (0.8 + Math.random() * 0.4));
  }

  private async connectAttempt(): Promise<void> {
    if (!this.wantConnected || this.connecting || this.state === "ready" || this.state === "auth_failed") return;
    if (this.socket !== undefined) return;
    this.connecting = true;
    const gen = ++this.gen;
    this.state = "connecting";
    this.notifyChange();
    try {
      await this.connectOnce(gen);
      this.connecting = false;
    } catch (error) {
      this.connecting = false;
      if (gen !== this.gen) return;
      const wiredError = asWiredError(error, "CONNECTION_FAILED");
      const authFailed = wiredError.serverCode === 510 || wiredError.serverCode === 511;
      this.finishDisconnect(gen, wiredError, authFailed);
    }
  }

  private async connectOnce(gen: number): Promise<void> {
    if (gen !== this.gen) throw staleError();
    this.state = "connecting";
    this.notifyChange();

    const socket = await this.openTls(this.config.port, this.config.connectTimeoutMs);
    if (gen !== this.gen) {
      socket.destroy();
      throw staleError();
    }
    this.attachSocket(socket, gen);

    this.state = "logging_in";
    this.notifyChange();

    const hello = this.armPending<ServerInfo>("HELLO", this.config.loginTimeoutMs, (msg, ctx) => {
      if (msg.id === 200) {
        const info = parseServerInfo(msg.args);
        this.serverInfo = info;
        ctx.resolve(info);
        return true;
      }
      return false;
    });
    try {
      await this.writeRaw(encodeCommand("HELLO"));
    } catch (error) {
      hello.reject(asWiredError(error, "CONNECTION_ERROR"));
    }
    await hello.promise;
    if (gen !== this.gen) throw staleError();
    if (!this.socket || this.socket.destroyed) throw new WiredError("CONNECTION_LOST", "Connection closed during login");

    const frames: Buffer[] = [];
    frames.push(encodeCommand("NICK", [this.desired.nick]));
    if (this.desired.icon !== undefined) {
      const iconArgs = [String(this.desired.icon)];
      if (this.desired.iconImageBase64 !== undefined) iconArgs.push(this.desired.iconImageBase64);
      frames.push(encodeCommand("ICON", iconArgs));
    }
    frames.push(encodeCommand("STATUS", [this.desired.status]));
    frames.push(encodeCommand("CLIENT", [clientVersionString()]));
    frames.push(encodeCommand("USER", [this.config.username]));
    frames.push(encodeCommand("PASS", [passwordToken(this.config.password)]));

    const login = this.armPending<number>("PASS", this.config.loginTimeoutMs, (msg, ctx) => {
      if (msg.id === 201) {
        ctx.resolve(numField(msg.args[0]));
        return true;
      }
      return false;
    });
    try {
      await this.writeRaw(Buffer.concat(frames));
    } catch (error) {
      login.reject(asWiredError(error, "CONNECTION_ERROR"));
    }
    const uid = await login.promise;
    if (gen !== this.gen) throw staleError();
    if (!this.socket || this.socket.destroyed) throw new WiredError("CONNECTION_LOST", "Connection closed during login");

    this.selfUid = uid;
    this.authenticated = true;
    this.state = "syncing";
    this.notifyChange();
    const publicChat = this.ensureChat(PUBLIC_CHAT);
    publicChat.members.add(uid);

    this.privileges = await this.refreshPrivileges();
    await this.who(PUBLIC_CHAT);
    if (gen !== this.gen) throw staleError();
    if (!this.socket || this.socket.destroyed) throw new WiredError("CONNECTION_LOST", "Connection closed during login");

    this.state = "ready";
    this.reconnectAttempt = 0;
    this.lastError = undefined;
    this.lastErrorInfo = undefined;
    this.startTimers();
    this.appendEvent("connection", {
      state: "ready",
      user_id: uid,
      server: `${this.config.host}:${this.config.port}`,
    });
  }

  private attachSocket(socket: TLSSocket, gen: number): void {
    this.socket = socket;
    this.lastSocketError = undefined;
    this.decoder.reset();

    socket.on("data", (chunk: Buffer) => {
      if (gen !== this.gen || this.socket !== socket) return;
      try {
        const frames = this.decoder.push(chunk);
        for (const frame of frames) {
          if (gen !== this.gen) return;
          const msg = parseWireMessage(frame);
          if (!msg) {
            logDebug(this.config.debug, "Ignoring unparseable wire frame");
            continue;
          }
          try {
            this.dispatch(msg);
          } catch (error) {
            logDebug(this.config.debug, `Error handling message ${msg.id}`, error);
          }
        }
      } catch (error) {
        this.lastSocketError = asWiredError(error, "PROTOCOL_ERROR");
        if (!socket.destroyed) socket.destroy();
      }
    });

    socket.on("error", (error: Error) => {
      if (gen !== this.gen) return;
      this.lastSocketError = asWiredError(error, "CONNECTION_ERROR");
      logDebug(this.config.debug, "Control socket error", error);
      if (!socket.destroyed) socket.destroy();
    });

    socket.on("close", () => {
      if (gen !== this.gen) return;
      this.handleSocketClosed(gen);
    });
  }

  private handleSocketClosed(gen: number): void {
    if (gen !== this.gen) return;
    const error = this.lastSocketError ?? new WiredError("CONNECTION_LOST", "Connection closed by server");
    if (this.connecting) {
      this.pending?.reject(error);
      return;
    }
    this.finishDisconnect(gen, error, false);
  }

  private failConnection(error: Error): void {
    const wiredError = asWiredError(error, "CONNECTION_ERROR");
    if (this.connecting) {
      if (this.socket && !this.socket.destroyed) this.socket.destroy();
      this.pending?.reject(wiredError);
      return;
    }
    if (this.socket !== undefined || this.state === "ready" || this.state === "syncing" || this.state === "logging_in") {
      this.finishDisconnect(this.gen, wiredError, false);
    }
  }

  private finishDisconnect(
    gen: number,
    error: WiredError,
    authFailed: boolean,
    options?: { schedule?: boolean; manual?: boolean; emit?: boolean },
  ): void {
    if (gen !== this.gen) return;
    this.gen++;
    this.connecting = false;
    this.authenticated = false;
    this.stopTimers();
    this.decoder.reset();

    const socket = this.socket;
    this.socket = undefined;

    const pending = this.pending;
    this.pending = undefined;
    pending?.reject(error);

    const waiters = this.transferWaiters;
    this.transferWaiters = [];
    for (const waiter of waiters) waiter.reject(error);

    this.connectionAbort.abort(error);
    this.connectionAbort = new AbortController();

    this.users.clear();
    this.chats.clear();
    this.images.clear();
    this.privileges = undefined;
    this.serverInfo = undefined;
    this.selfUid = undefined;

    this.state = authFailed ? "auth_failed" : "disconnected";
    if (options?.manual) {
      this.lastError = undefined;
      this.lastErrorInfo = undefined;
    } else {
      this.lastError = error.message;
      this.lastErrorInfo = { code: error.code, message: error.message };
    }

    if (socket) {
      socket.removeAllListeners();
      socket.on("error", () => {});
      socket.destroy();
    }

    if (options?.emit !== false) {
      this.appendEvent("connection", {
        state: this.state,
        ...(authFailed ? { fatal: true } : {}),
        ...(options?.manual ? { reason: "manual" } : this.lastErrorInfo ? { error: this.lastErrorInfo } : {}),
      });
    } else {
      this.notifyChange();
    }

    if (options?.schedule !== false && this.wantConnected && !authFailed) {
      this.reconnectAttempt += 1;
      this.scheduleReconnect(this.backoffDelay());
    } else if (authFailed || !this.wantConnected) {
      this.clearConnectTimer();
    }
  }

  private async openTls(port: number, timeoutMs: number, signal?: AbortSignal): Promise<TLSSocket> {
    if (signal?.aborted) throw cancelledError();
    const cfg = this.config;
    const pinning = cfg.tls.fingerprintSha256 !== undefined;
    const rejectUnauthorized = !(cfg.tls.insecure || pinning);
    const options: ConnectionOptions = {
      host: cfg.host,
      port,
      rejectUnauthorized,
      minVersion: "TLSv1.2",
      ...(cfg.tls.ca ? { ca: cfg.tls.ca } : {}),
      ...(cfg.tls.serverName
        ? { servername: cfg.tls.serverName }
        : isIP(cfg.host) === 0
          ? { servername: cfg.host }
          : {}),
    };

    return await new Promise<TLSSocket>((resolve, reject) => {
      let settled = false;
      const socket = tlsConnect(options);
      socket.setNoDelay(true);
      socket.on("error", () => {});
      let timer: ReturnType<typeof setTimeout> | undefined;

      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        socket.removeListener("secureConnect", onSecure);
        socket.removeListener("error", onError);
        socket.removeListener("close", onClose);
        socket.destroy();
        reject(error);
      };
      const onAbort = (): void => fail(cancelledError());
      const onClose = (): void =>
        fail(new WiredError("CONNECTION_LOST", `Connection to ${cfg.host}:${port} closed during TLS handshake`));
      const onError = (error: Error): void => fail(explainTlsError(error, cfg));
      const onSecure = (): void => {
        if (settled) return;
        try {
          if (cfg.tls.fingerprintSha256) {
            const cert = socket.getPeerCertificate(true);
            if (!cert || !cert.raw) throw new WiredError("TLS_ERROR", "Server did not present a certificate");
            const actual = createHash("sha256").update(cert.raw).digest("hex");
            if (actual !== cfg.tls.fingerprintSha256) {
              throw new WiredError(
                "TLS_FINGERPRINT_MISMATCH",
                `Server certificate SHA-256 is ${actual}, expected ${cfg.tls.fingerprintSha256}`,
              );
            }
          }
          settled = true;
          if (timer) clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          socket.removeListener("secureConnect", onSecure);
          socket.removeListener("close", onClose);
          socket.removeListener("error", onError);
          resolve(socket);
        } catch (error) {
          fail(asWiredError(error, "TLS_ERROR"));
        }
      };

      timer = setTimeout(() => {
        fail(new WiredError("CONNECT_TIMEOUT", `TLS connection to ${cfg.host}:${port} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      socket.once("secureConnect", onSecure);
      socket.once("error", onError);
      socket.once("close", onClose);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private writeSocket(socket: TLSSocket, buffer: Buffer): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (socket.destroyed) {
        reject(new WiredError("NOT_CONNECTED", "Socket is closed"));
        return;
      }
      let settled = false;
      const onError = (error: Error): void => {
        if (settled) return;
        settled = true;
        socket.removeListener("error", onError);
        reject(asWiredError(error, "CONNECTION_ERROR"));
      };
      socket.once("error", onError);
      socket.write(buffer, (error?: Error | null) => {
        if (settled) return;
        settled = true;
        socket.removeListener("error", onError);
        if (error) reject(asWiredError(error, "CONNECTION_ERROR"));
        else resolve();
      });
    });
  }

  private async writeRaw(buffer: Buffer): Promise<void> {
    const socket = this.socket;
    if (!socket) throw new WiredError("NOT_CONNECTED", this.lastError ?? "Not connected");
    await this.writeSocket(socket, buffer);
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queueTail.then(fn);
    this.queueTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private requireAuthenticated(): void {
    if (!this.authenticated || !this.socket || this.socket.destroyed) {
      throw new WiredError("NOT_CONNECTED", this.lastError ?? "Not connected");
    }
  }

  private armPending<T>(
    command: string,
    timeoutMs: number,
    onMessage: (msg: WireMessage, ctx: PendingContext<T>) => boolean,
    options?: { autoError?: boolean },
  ): PendingHandle<T> {
    if (this.pending) {
      throw new WiredError("INTERNAL_ERROR", `A command is already in flight: ${this.pending.command}`);
    }
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let resolvePromise!: (value: T) => void;
    let rejectPromise!: (error: Error) => void;
    const promise = new Promise<T>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });

    const cleanup = (): void => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (this.pending === request) this.pending = undefined;
    };
    const settleResolve = (value: T): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise(value);
    };
    const settleReject = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(error);
    };

    const request: PendingRequest = {
      command,
      reject: settleReject,
      accept: (msg: WireMessage): boolean => {
        if (settled) return false;
        if (msg.id >= 500 && msg.id < 600 && options?.autoError !== false) {
          settleReject(WiredError.fromServer(msg.id, msg.args));
          return true;
        }
        return onMessage(msg, { resolve: settleResolve, reject: settleReject });
      },
    };
    this.pending = request;

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        const error = new WiredError("COMMAND_TIMEOUT", `${command} timed out after ${timeoutMs}ms`);
        settleReject(error);
        this.failConnection(error);
      }, timeoutMs);
    }

    return { promise, reject: settleReject };
  }

  private command<T>(
    commandName: string,
    args: string[],
    onMessage: (msg: WireMessage, ctx: PendingContext<T>) => boolean,
    timeoutMs = this.config.commandTimeoutMs,
  ): Promise<T> {
    return this.enqueue(async () => {
      this.requireAuthenticated();
      const handle = this.armPending<T>(commandName, timeoutMs, onMessage);
      try {
        await this.writeRaw(encodeCommand(commandName, args));
      } catch (error) {
        handle.reject(asWiredError(error, "CONNECTION_ERROR"));
      }
      return await handle.promise;
    });
  }

  private async fenceNow(commandName: string, args: string[]): Promise<void> {
    this.requireAuthenticated();
    let deferredError: WiredError | undefined;
    const handle = this.armPending<void>(
      commandName,
      this.config.commandTimeoutMs,
      (msg, ctx) => {
        if (msg.id >= 500 && msg.id < 600) {
          if (!deferredError) deferredError = WiredError.fromServer(msg.id, msg.args);
          return true;
        }
        if (msg.id === 202) {
          if (deferredError) ctx.reject(deferredError);
          else ctx.resolve(undefined);
          return true;
        }
        return false;
      },
      { autoError: false },
    );
    const frame = Buffer.concat([encodeCommand(commandName, args), encodeCommand("PING")]);
    try {
      await this.writeRaw(frame);
    } catch (error) {
      handle.reject(asWiredError(error, "CONNECTION_ERROR"));
    }
    await handle.promise;
  }

  /** Execute a command that has no success reply; PING acts as an ordering fence. */
  fence(commandName: string, args: string[] = []): Promise<void> {
    return this.enqueue(() => this.fenceNow(commandName, args));
  }

  private dispatch(msg: WireMessage): void {
    if (this.pending) {
      if (this.pending.accept(msg)) return;
    }
    if (this.routeTransferReply(msg)) return;
    this.handleAsyncMessage(msg);
  }

  private routeTransferReply(msg: WireMessage): boolean {
    if (msg.id === 400 || msg.id === 401) {
      const path = msg.args[0] ?? "";
      if (!path) return false;
      const normalized = normalizeRemotePath(path);
      const index = this.transferWaiters.findIndex((waiter) => waiter.normalizedPath === normalized);
      if (index === -1) return false;
      const waiter = this.transferWaiters[index];
      if (msg.id === 401) {
        waiter.queuePosition = numField(msg.args[1]);
        if (!waiter.cancelled) waiter.onQueued?.(waiter.queuePosition);
        return true;
      }
      this.transferWaiters.splice(index, 1);
      waiter.resolve(parseTransferReady(msg.args));
      return true;
    }
    if (msg.id >= 500 && msg.id < 600) {
      const waiter = this.transferWaiters.shift();
      if (!waiter) return false;
      waiter.reject(WiredError.fromServer(msg.id, msg.args));
      return true;
    }
    return false;
  }

  private handleAsyncMessage(msg: WireMessage): void {
    const args = msg.args;
    switch (msg.id) {
      case 200: {
        this.serverInfo = parseServerInfo(args);
        this.appendEvent("server_info", { server: this.serverInfo }, 200);
        return;
      }
      case 300:
        this.appendEvent(
          "chat",
          { chat: numField(args[0]), user: numField(args[1]), message: args[2] ?? "" },
          300,
        );
        return;
      case 301:
        this.appendEvent(
          "action",
          { chat: numField(args[0]), user: numField(args[1]), message: args[2] ?? "" },
          301,
        );
        return;
      case 302:
        this.applyPresence(args, true);
        return;
      case 303:
        this.applyLeave(args);
        return;
      case 304:
        this.applyStatusChange(args);
        return;
      case 305:
        this.appendEvent(
          "private_message",
          { user: numField(args[0]), message: args[1] ?? "" },
          305,
        );
        return;
      case 306:
      case 307: {
        const victim = numField(args[0]);
        const killer = numField(args[1]);
        const message = args[2] ?? "";
        const type = msg.id === 306 ? "kicked" : "banned";
        this.appendEvent(type, { victim, killer, message }, msg.id);
        if (victim === this.selfUid) {
          // Do not auto-reconnect into a kick/ban; the user can call wired_session reconnect.
          this.wantConnected = false;
          const killerInfo = this.users.get(killer);
          const by = killerInfo?.nick ?? String(killer);
          const error = new WiredError(
            msg.id === 306 ? "KICKED" : "BANNED",
            `You were ${type} by ${by}: ${message}`,
          );
          this.finishDisconnect(this.gen, error, false, { schedule: false });
          return;
        }
        // The server removes kicked/banned clients without a 303 user_left broadcast.
        for (const chat of this.chats.values()) chat.members.delete(victim);
        this.users.delete(victim);
        this.images.delete(victim);
        return;
      }
      case 309:
        this.appendEvent(
          "broadcast",
          { user: numField(args[0]), message: args[1] ?? "" },
          309,
        );
        return;
      case 322:
        this.appendEvent(
          "news_posted",
          { nick: args[0] ?? "", time: args[1] ?? "", post: args[2] ?? "" },
          322,
        );
        return;
      case 331: {
        const chat = numField(args[0]);
        const user = numField(args[1]);
        const chatInfo = this.ensureChat(chat);
        chatInfo.members.add(user);
        this.appendEvent("private_chat_invited", { chat, user, inviter: user }, 331);
        return;
      }
      case 332: {
        const chat = numField(args[0]);
        const user = numField(args[1]);
        this.appendEvent("private_chat_declined", { chat, user }, 332);
        return;
      }
      case 340: {
        const user = numField(args[0]);
        const imageBase64 = args[1] ?? "";
        const bytes = imageBase64 ? Buffer.from(imageBase64, "base64") : Buffer.alloc(0);
        if (bytes.length > 0) {
          this.images.set(user, bytes);
          const existing = this.users.get(user);
          if (existing) existing.hasImage = true;
        } else {
          this.images.delete(user);
          const existing = this.users.get(user);
          if (existing) existing.hasImage = false;
        }
        this.appendEvent("user_image", { user, bytes: bytes.length, has_image: bytes.length > 0 }, 340);
        return;
      }
      case 341: {
        const chat = numField(args[0]);
        const chatInfo = this.ensureChat(chat);
        chatInfo.topic = args[5] ?? "";
        chatInfo.topicNick = args[1] ?? "";
        chatInfo.topicLogin = args[2] ?? "";
        chatInfo.topicIp = args[3] ?? "";
        chatInfo.topicTime = args[4] ?? "";
        this.appendEvent(
          "topic_changed",
          { chat, nick: chatInfo.topicNick, login: chatInfo.topicLogin, ip: chatInfo.topicIp, time: chatInfo.topicTime, topic: chatInfo.topic },
          341,
        );
        return;
      }
      case 602: {
        this.privileges = parsePrivileges(args, 0);
        this.appendEvent("privileges_changed", { privileges: this.privileges }, 602);
        return;
      }
      default:
        break;
    }

    if (msg.id >= 500 && msg.id < 600) {
      const error = WiredError.fromServer(msg.id, args);
      this.appendEvent("server_error", { message: error.message, server_message: error.serverMessage }, msg.id);
      return;
    }
    logDebug(this.config.debug, `Unhandled or late message ${msg.id}`);
  }

  private appendEvent(type: string, data: Record<string, unknown>, code?: number): HubEvent {
    const event: HubEvent = {
      seq: ++this.eventSeq,
      at: new Date().toISOString(),
      type,
      ...(code !== undefined ? { code } : {}),
      ...data,
    };
    this.eventLog.push(event);
    const overflow = this.eventLog.length - this.config.eventBuffer;
    if (overflow > 0) this.eventLog.splice(0, overflow);
    this.notifyChange();
    return event;
  }

  private notifyChange(): void {
    if (this.changeWaiters.size === 0) return;
    const waiters = [...this.changeWaiters];
    this.changeWaiters.clear();
    for (const waiter of waiters) waiter();
  }

  private waitForChange(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(cancelledError());
    return new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        this.changeWaiters.delete(wake);
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const wake = (): void => finish();
      const onAbort = (): void => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        this.changeWaiters.delete(wake);
        reject(cancelledError());
      };
      this.changeWaiters.add(wake);
      signal?.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(finish, Math.max(0, timeoutMs));
    });
  }

  private ensureChat(id: number): ChatInfo {
    let chat = this.chats.get(id);
    if (!chat) {
      chat = { id, members: new Set<number>() };
      this.chats.set(id, chat);
    }
    return chat;
  }

  private presenceSummary(user: UserInfo): Record<string, unknown> {
    return {
      id: user.id,
      ...(user.nick !== undefined ? { nick: user.nick } : {}),
      ...(user.login !== undefined ? { login: user.login } : {}),
      ...(user.ip !== undefined ? { ip: user.ip } : {}),
      ...(user.host !== undefined ? { host: user.host } : {}),
      ...(user.idle !== undefined ? { idle: user.idle } : {}),
      ...(user.admin !== undefined ? { admin: user.admin } : {}),
      ...(user.icon !== undefined ? { icon: user.icon } : {}),
      ...(user.status !== undefined ? { status: user.status } : {}),
      ...(user.hasImage !== undefined ? { has_image: user.hasImage } : {}),
    };
  }

  private parsePresence(args: string[], offset: number): { chat: number; user: UserInfo } | undefined {
    if (args.length < offset + 2) return undefined;
    const chat = numField(args[offset]);
    const uid = numField(args[offset + 1]);
    const info: UserInfo = {
      id: uid,
      idle: boolField(args[offset + 2]),
      admin: boolField(args[offset + 3]),
      icon: numField(args[offset + 4]),
      nick: args[offset + 5] ?? "",
      login: args[offset + 6] ?? "",
      ip: args[offset + 7] ?? "",
      host: args[offset + 8] ?? "",
      status: args[offset + 9] ?? "",
    };
    const imageBase64 = args[offset + 10];
    if (imageBase64 !== undefined) {
      if (imageBase64) {
        const bytes = Buffer.from(imageBase64, "base64");
        if (bytes.length > 0) {
          this.images.set(uid, bytes);
          info.hasImage = true;
        } else {
          this.images.delete(uid);
          info.hasImage = false;
        }
      } else {
        this.images.delete(uid);
        info.hasImage = false;
      }
    } else {
      info.hasImage = this.images.has(uid);
    }
    const existing = this.users.get(uid);
    this.users.set(uid, { ...existing, ...info });
    return { chat, user: info };
  }

  private applyPresence(args: string[], emit: boolean): void {
    const parsed = this.parsePresence(args, 0);
    if (!parsed) return;
    const chat = this.ensureChat(parsed.chat);
    chat.members.add(parsed.user.id);
    if (emit) {
      this.appendEvent(
        "user_joined",
        { chat: parsed.chat, user: parsed.user.id, presence: this.presenceSummary(this.users.get(parsed.user.id) ?? parsed.user) },
        302,
      );
    }
  }

  private applyLeave(args: string[]): void {
    const chatId = numField(args[0]);
    const uid = numField(args[1]);
    const chat = this.chats.get(chatId);
    if (chat) {
      chat.members.delete(uid);
      if (chatId !== PUBLIC_CHAT && chat.members.size === 0) this.chats.delete(chatId);
    }
    if (chatId === PUBLIC_CHAT) {
      for (const other of this.chats.values()) other.members.delete(uid);
      this.users.delete(uid);
      this.images.delete(uid);
    }
    this.appendEvent("user_left", { chat: chatId, user: uid }, 303);
  }

  private applyStatusChange(args: string[]): void {
    const uid = numField(args[0]);
    const existing = this.users.get(uid);
    const updated: UserInfo = {
      ...(existing ?? { id: uid }),
      id: uid,
      idle: boolField(args[1]),
      admin: boolField(args[2]),
      icon: numField(args[3]),
      nick: args[4] ?? existing?.nick ?? "",
      status: args[5] ?? existing?.status ?? "",
    };
    this.users.set(uid, updated);
    this.appendEvent(
      "user_changed",
      { user: uid, presence: this.presenceSummary(updated) },
      304,
    );
  }

  /**
   * WHO with a PING fence: the server replies 310...311/311 only to members of the chat,
   * and stays silent otherwise. Waiting for 311 or a preceding 202 distinguishes the two
   * without risking a timeout on non-member chats.
   */
  async probeWho(chatId: number): Promise<UserInfo[] | null> {
    const cid = Math.trunc(chatId);
    return this.enqueue(async () => {
      this.requireAuthenticated();
      const collected: UserInfo[] = [];
      let doneReceived = false;
      let pingReceived = false;
      const handle = this.armPending<UserInfo[] | null>("WHO", this.config.commandTimeoutMs, (msg, ctx) => {
        const finish = (): void => {
          const chat = this.ensureChat(cid);
          chat.members = new Set(collected.map((user) => user.id));
          ctx.resolve(collected.map((user) => this.users.get(user.id) ?? user));
        };
        if (msg.id === 310) {
          const parsed = this.parsePresence(msg.args, 0);
          if (parsed && parsed.chat === cid) {
            collected.push(this.users.get(parsed.user.id) ?? parsed.user);
          }
          return true;
        }
        if (msg.id === 311) {
          doneReceived = true;
          if (pingReceived) finish();
          return true;
        }
        if (msg.id === 202) {
          pingReceived = true;
          if (!doneReceived) {
            ctx.resolve(null);
            return true;
          }
          finish();
          return true;
        }
        return false;
      });
      const frame = Buffer.concat([encodeCommand("WHO", [String(cid)]), encodeCommand("PING")]);
      try {
        await this.writeRaw(frame);
      } catch (error) {
        handle.reject(asWiredError(error, "CONNECTION_ERROR"));
      }
      return await handle.promise;
    });
  }

  async who(chatId: number): Promise<UserInfo[]> {
    const cid = Math.trunc(chatId);
    const users = await this.probeWho(cid);
    if (users === null) {
      if (cid !== PUBLIC_CHAT) {
        this.chats.delete(cid);
      }
      throw new WiredError("NOT_IN_CHAT", `Not a member of chat ${cid}; join it first`);
    }
    return users;
  }

  async ping(timeoutMs = this.config.commandTimeoutMs): Promise<number> {
    const started = performance.now();
    await this.command<void>(
      "PING",
      [],
      (msg, ctx) => {
        if (msg.id === 202) {
          ctx.resolve(undefined);
          return true;
        }
        return false;
      },
      timeoutMs,
    );
    return Math.max(0, performance.now() - started);
  }

  async refreshPrivileges(timeoutMs = this.config.commandTimeoutMs): Promise<Privileges> {
    const privileges = await this.command<Privileges>(
      "PRIVILEGES",
      [],
      (msg, ctx) => {
        if (msg.id === 602) {
          const parsed = parsePrivileges(msg.args, 0);
          this.privileges = parsed;
          ctx.resolve(parsed);
          return true;
        }
        return false;
      },
      timeoutMs,
    );
    return privileges;
  }

  async banner(): Promise<string> {
    return this.command<string>("BANNER", [], (msg, ctx) => {
      if (msg.id === 203) {
        ctx.resolve(msg.args[0] ?? "");
        return true;
      }
      return false;
    });
  }

  async info(userId: number): Promise<ClientInfo> {
    return this.command<ClientInfo>("INFO", [String(Math.trunc(userId))], (msg, ctx) => {
      if (msg.id === 308) {
        const info = this.parseClientInfo(msg.args);
        this.cacheClientInfo(info);
        ctx.resolve(info);
        return true;
      }
      return false;
    });
  }

  private parseClientInfo(args: string[]): ClientInfo {
    const uid = numField(args[0]);
    const info: ClientInfo = {
      id: uid,
      idle: boolField(args[1]),
      admin: boolField(args[2]),
      icon: numField(args[3]),
      nick: args[4] ?? "",
      login: args[5] ?? "",
      ip: args[6] ?? "",
      host: args[7] ?? "",
      clientVersion: args[8] ?? "",
      cipherName: args[9] ?? "",
      cipherBits: numField(args[10]),
      loginTime: args[11] ?? "",
      idleTime: args[12] ?? "",
      downloads: parseTransferField(args[13]),
      uploads: parseTransferField(args[14]),
      status: args[15] ?? "",
    };
    const imageBase64 = args[16];
    if (imageBase64 !== undefined) {
      if (imageBase64) {
        const bytes = Buffer.from(imageBase64, "base64");
        if (bytes.length > 0) {
          this.images.set(uid, bytes);
          info.hasImage = true;
        } else {
          this.images.delete(uid);
          info.hasImage = false;
        }
      } else {
        this.images.delete(uid);
        info.hasImage = false;
      }
    } else {
      info.hasImage = this.images.has(uid);
    }
    return info;
  }

  private cacheClientInfo(info: ClientInfo): void {
    const existing = this.users.get(info.id);
    const patch: Partial<UserInfo> = {
      nick: info.nick,
      login: info.login,
      ip: info.ip,
      host: info.host,
      idle: info.idle,
      admin: info.admin,
      icon: info.icon,
      status: info.status,
      hasImage: info.hasImage,
    };
    this.users.set(info.id, { ...(existing ?? { id: info.id }), ...patch, id: info.id });
  }

  async stat(remotePath: string): Promise<FileStat> {
    const path = normalizeRemotePath(remotePath);
    return this.command<FileStat>("STAT", [path], (msg, ctx) => {
      if (msg.id === 402) {
        const args = msg.args;
        const type = numField(args[1]);
        ctx.resolve({
          path: args[0] ?? path,
          type,
          typeName: FILE_TYPE_NAMES[type] ?? "unknown",
          size: numField(args[2]),
          created: args[3] ?? "",
          modified: args[4] ?? "",
          checksum: args[5] ?? "",
          comment: args[6] ?? "",
        });
        return true;
      }
      return false;
    });
  }

  async list(remotePath: string): Promise<ListResult> {
    const path = normalizeRemotePath(remotePath);
    const entries: FileEntry[] = [];
    return this.command<ListResult>(
      "LIST",
      [path],
      (msg, ctx) => {
        if (msg.id === 410) {
          entries.push(parseFileFields(msg.args, 0));
          return true;
        }
        if (msg.id === 411) {
          ctx.resolve({ path: msg.args[0] ?? path, entries, free: numField(msg.args[1]) });
          return true;
        }
        return false;
      },
      Math.max(this.config.commandTimeoutMs, 120000),
    );
  }

  async search(query: string): Promise<FileEntry[]> {
    const entries: FileEntry[] = [];
    return this.command<FileEntry[]>(
      "SEARCH",
      [query],
      (msg, ctx) => {
        if (msg.id === 420) {
          entries.push(parseFileFields(msg.args, 0));
          return true;
        }
        if (msg.id === 421) {
          ctx.resolve(entries);
          return true;
        }
        return false;
      },
      Math.max(this.config.commandTimeoutMs, 120000),
    );
  }

  async news(): Promise<NewsItem[]> {
    const items: NewsItem[] = [];
    return this.command<NewsItem[]>("NEWS", [], (msg, ctx) => {
      if (msg.id === 320) {
        items.push({ nick: msg.args[0] ?? "", time: msg.args[1] ?? "", post: msg.args[2] ?? "" });
        return true;
      }
      if (msg.id === 321) {
        ctx.resolve(items);
        return true;
      }
      return false;
    });
  }

  async userNames(): Promise<string[]> {
    const names: string[] = [];
    return this.command<string[]>("USERS", [], (msg, ctx) => {
      if (msg.id === 610) {
        names.push(msg.args[0] ?? "");
        return true;
      }
      if (msg.id === 611) {
        ctx.resolve(names);
        return true;
      }
      return false;
    });
  }

  async groupNames(): Promise<string[]> {
    const names: string[] = [];
    return this.command<string[]>("GROUPS", [], (msg, ctx) => {
      if (msg.id === 620) {
        names.push(msg.args[0] ?? "");
        return true;
      }
      if (msg.id === 621) {
        ctx.resolve(names);
        return true;
      }
      return false;
    });
  }

  async readUser(name: string): Promise<UserAccount> {
    return this.command<UserAccount>("READUSER", [name], (msg, ctx) => {
      if (msg.id === 600) {
        const args = msg.args;
        ctx.resolve({
          name: args[0] ?? name,
          password: args[1] ?? "",
          group: args[2] ?? "",
          privileges: parsePrivileges(args, 3),
        });
        return true;
      }
      return false;
    });
  }

  async readGroup(name: string): Promise<GroupAccount> {
    return this.command<GroupAccount>("READGROUP", [name], (msg, ctx) => {
      if (msg.id === 601) {
        const args = msg.args;
        ctx.resolve({ name: args[0] ?? name, privileges: parsePrivileges(args, 1) });
        return true;
      }
      return false;
    });
  }

  async privChat(): Promise<number> {
    return this.command<number>("PRIVCHAT", [], (msg, ctx) => {
      if (msg.id === 330) {
        const chatId = numField(msg.args[0]);
        const chat = this.ensureChat(chatId);
        if (this.selfUid !== undefined) chat.members.add(this.selfUid);
        ctx.resolve(chatId);
        return true;
      }
      return false;
    });
  }

  async events(options: EventsOptions): Promise<EventsResult> {
    const limit = Math.max(1, Math.min(500, Math.trunc(options.limit ?? 100)));
    const waitMs = Math.max(0, Math.min(600000, Math.trunc(options.waitMs ?? 0)));
    const typeFilter = options.types && options.types.length > 0 ? new Set(options.types) : undefined;
    let cursor = options.since ?? this.lastDeliveredCursor;
    if (!Number.isFinite(cursor) || cursor < 0) cursor = 0;
    cursor = Math.trunc(cursor);
    const deadline = Date.now() + waitMs;
    let gap: EventGap | undefined;

    const collect = (fromCursor: number): { events: HubEvent[]; nextCursor: number; inspected: number; latest: number } => {
      const latest = this.eventSeq;
      let scanFrom = fromCursor > latest ? latest : fromCursor;
      const oldest = this.eventLog.length > 0 ? this.eventLog[0].seq : latest + 1;
      if (scanFrom < oldest - 1) {
        if (!gap) gap = { from: scanFrom + 1, to: oldest - 1 };
        scanFrom = oldest - 1;
      }
      const matched: HubEvent[] = [];
      let inspected = scanFrom;
      let limitHit = false;
      for (const event of this.eventLog) {
        if (event.seq <= scanFrom) continue;
        inspected = event.seq;
        const matchesType = !typeFilter || typeFilter.has(event.type);
        const matchesChat = options.chatId === undefined || event.chat === options.chatId;
        if (!matchesType || !matchesChat) continue;
        if (matched.length >= limit) {
          limitHit = true;
          break;
        }
        matched.push(event);
      }
      let nextCursor: number;
      if (limitHit && matched.length > 0) nextCursor = matched[matched.length - 1].seq;
      else nextCursor = inspected;
      return { events: matched, nextCursor, inspected, latest };
    };

    for (;;) {
      const batch = collect(cursor);
      if (batch.events.length > 0) {
        this.lastDeliveredCursor = Math.max(this.lastDeliveredCursor, batch.nextCursor);
        return {
          events: batch.events,
          next_cursor: batch.nextCursor,
          latest_cursor: batch.latest,
          ...(gap ? { gap } : {}),
        };
      }
      cursor = batch.nextCursor;
      const remaining = waitMs <= 0 ? 0 : deadline - Date.now();
      if (remaining <= 0) {
        this.lastDeliveredCursor = Math.max(this.lastDeliveredCursor, cursor);
        return {
          events: [],
          next_cursor: cursor,
          latest_cursor: batch.latest,
          ...(gap ? { gap } : {}),
        };
      }
      try {
        await this.waitForChange(remaining, options.signal);
      } catch (error) {
        throw error;
      }
    }
  }

  statusSnapshot(): Record<string, unknown> {
    const self = this.selfUid !== undefined ? this.users.get(this.selfUid) : undefined;
    const selfSummary = {
      id: this.selfUid ?? null,
      nick: self?.nick ?? this.desired.nick,
      login: self?.login ?? this.config.username,
      status: self?.status ?? this.desired.status,
      icon: self?.icon ?? this.desired.icon ?? null,
      idle: self?.idle ?? null,
      admin: self?.admin ?? null,
      has_image: self?.hasImage ?? false,
    };
    const chats = [...this.chats.values()].map((chat) => ({
      id: chat.id,
      topic: chat.topic ?? null,
      topic_by: chat.topicNick
        ? {
            nick: chat.topicNick,
            login: chat.topicLogin,
            ip: chat.topicIp,
            time: chat.topicTime,
          }
        : null,
      members: [...chat.members],
    }));
    return {
      connection: {
        state: this.state,
        host: this.config.host,
        port: this.config.port,
        transfer_port: this.config.transferPort,
        auto_reconnect: this.wantConnected,
        reconnect_attempt: this.reconnectAttempt,
        last_error: this.lastErrorInfo ?? null,
        heartbeat_ms: this.config.heartbeatMs,
        keep_active_ms: this.config.keepActiveMs,
        local_root: this.config.localRoot,
      },
      server: this.serverInfo ?? null,
      self: selfSummary,
      privileges: this.privileges ?? null,
      chats,
      users: [...this.users.values()].map((user) => this.presenceSummary(user)),
      events: {
        latest_cursor: this.eventSeq,
        last_delivered_cursor: this.lastDeliveredCursor,
        buffered: this.eventLog.length,
        capacity: this.config.eventBuffer,
      },
    };
  }

  getImage(userId: number): Buffer | undefined {
    return this.images.get(userId);
  }

  userView(user: UserInfo): Record<string, unknown> {
    return this.presenceSummary(user);
  }

  async requestTransfer(mode: "get" | "put", options: TransferRequestOptions): Promise<TransferReady> {
    const path = normalizeRemotePath(options.path);
    const args =
      mode === "get"
        ? [path, String(Math.trunc(options.offset ?? 0))]
        : [path, String(options.size ?? 0), options.checksum ?? ""];
    const signal = options.signal;

    const first = await this.enqueue(async (): Promise<{ ready?: TransferReady; waiter?: TransferWaiter; cancelled?: boolean }> => {
      this.requireAuthenticated();
      let aborted = signal?.aborted ?? false;
      const onAbort = (): void => {
        aborted = true;
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const handle = this.armPending<FirstTransferReply>(mode === "get" ? "GET" : "PUT", this.config.commandTimeoutMs, (msg, ctx) => {
          if (msg.id === 401 || msg.id === 400) {
            const responsePath = msg.args[0] ?? "";
            if (responsePath) {
              const normalized = normalizeRemotePath(responsePath);
              if (this.transferWaiters.some((waiter) => waiter.normalizedPath === normalized)) return false;
            }
            if (msg.id === 401) {
              const waiter = this.createTransferWaiter(responsePath || path, mode, options.onQueued);
              if (aborted) waiter.cancelled = true;
              ctx.resolve({ waiter });
              return true;
            }
            ctx.resolve({ ready: parseTransferReady(msg.args) });
            return true;
          }
          return false;
        });
        try {
          await this.writeRaw(encodeCommand(mode === "get" ? "GET" : "PUT", args));
        } catch (error) {
          handle.reject(asWiredError(error, "CONNECTION_ERROR"));
        }
        const reply = await handle.promise;
        if (aborted) {
          if (reply.waiter) reply.waiter.cancelled = true;
          return { waiter: reply.waiter, cancelled: true };
        }
        return reply;
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    });

    if (first.cancelled) throw cancelledError();
    if (first.ready) return first.ready;
    if (!first.waiter) throw new WiredError("INTERNAL_ERROR", "Transfer request completed without a reply");
    return await this.awaitTransferWaiter(first.waiter, signal);
  }

  private createTransferWaiter(path: string, mode: "get" | "put", onQueued?: (position: number) => void): TransferWaiter {
    let resolveFn!: (ready: TransferReady) => void;
    let rejectFn!: (error: Error) => void;
    const promise = new Promise<TransferReady>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });
    promise.catch(() => {});
    const waiter: TransferWaiter = {
      path,
      normalizedPath: normalizeRemotePath(path),
      mode,
      queuePosition: 0,
      cancelled: false,
      onQueued,
      resolve: resolveFn,
      reject: rejectFn,
      promise,
    };
    this.transferWaiters.push(waiter);
    return waiter;
  }

  private async awaitTransferWaiter(waiter: TransferWaiter, signal?: AbortSignal): Promise<TransferReady> {
    if (signal?.aborted) {
      waiter.cancelled = true;
      throw cancelledError();
    }
    return await new Promise<TransferReady>((resolve, reject) => {
      let done = false;
      const onAbort = (): void => {
        if (done) return;
        done = true;
        waiter.cancelled = true;
        reject(cancelledError());
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      waiter.promise.then(
        (ready) => {
          if (done) return;
          done = true;
          signal?.removeEventListener("abort", onAbort);
          resolve(ready);
        },
        (error: Error) => {
          if (done) return;
          done = true;
          signal?.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
  }

  async openTransferConnection(hash: string, signal?: AbortSignal): Promise<TransferConnection> {
    this.requireAuthenticated();
    const controller = new AbortController();
    const onControlAbort = (): void => controller.abort(new WiredError("DISCONNECTED", "Control connection lost"));
    const onExternalAbort = (): void => controller.abort(cancelledError());
    if (this.connectionAbort.signal.aborted) controller.abort(new WiredError("DISCONNECTED", "Control connection lost"));
    this.connectionAbort.signal.addEventListener("abort", onControlAbort, { once: true });
    signal?.addEventListener("abort", onExternalAbort, { once: true });
    if (signal?.aborted) onExternalAbort();
    const dispose = (): void => {
      this.connectionAbort.signal.removeEventListener("abort", onControlAbort);
      signal?.removeEventListener("abort", onExternalAbort);
    };
    try {
      const socket = await this.openTls(this.config.transferPort, this.config.connectTimeoutMs, controller.signal);
      if (controller.signal.aborted) {
        socket.destroy();
        throw asWiredError(controller.signal.reason, "CANCELLED");
      }
      try {
        await this.writeSocket(socket, encodeCommand("TRANSFER", [hash]));
      } catch (error) {
        socket.destroy();
        throw error;
      }
      return { socket, signal: controller.signal, dispose };
    } catch (error) {
      dispose();
      throw asWiredError(error, "TRANSFER_FAILED");
    }
  }

}

function explainTlsError(error: Error, cfg: WiredConfig): WiredError {
  const message = error.message;
  const lower = message.toLowerCase();
  if (
    !cfg.tls.insecure &&
    !cfg.tls.fingerprintSha256 &&
    (lower.includes("self-signed") ||
      lower.includes("self signed") ||
      lower.includes("unable to verify") ||
      lower.includes("altname") ||
      lower.includes("certificate"))
  ) {
    return new WiredError(
      "TLS_ERROR",
      `TLS verification failed: ${message}. For a self-signed server set WIRED_TLS_FINGERPRINT to the certificate SHA-256 or WIRED_TLS_CA to its CA file (or explicitly WIRED_TLS_INSECURE=1).`,
      { cause: error },
    );
  }
  return new WiredError("CONNECTION_ERROR", `TLS connection failed: ${message}`, { cause: error });
}
