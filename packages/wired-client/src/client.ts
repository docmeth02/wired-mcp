import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { performance } from "node:perf_hooks";
import { connect as tlsConnect, type ConnectionOptions, type TLSSocket } from "node:tls";
import {
  attrBoolean,
  attrId64,
  attrNumber,
  parseAttributes,
  type ParsedAttributes,
} from "./attributes.ts";
import { GS_CHAR, FILE_TYPE_NAMES, MAX_TEXT_BYTES, PUBLIC_CHAT, RS_CHAR } from "./constants.ts";
import { persistTlsFingerprint, type WiredClientConfig } from "./config.ts";
import { passwordToken } from "./checksum.ts";
import {
  encodeCommand,
  encodeTaggedCommand,
  FrameDecoder,
  parseWireMessage,
  numField,
  boolField,
  clientVersionString,
  type OutgoingAttribute,
  type WireMessage,
} from "./encoding.ts";
import { WiredError, toErrorMessage } from "./errors.ts";
import { createLogger, type WiredLogger } from "./log.ts";
import { parsePrivileges, type Privileges } from "./privileges.ts";
import {
  EXTENSION_OFFER,
  isConversationRef,
  normalizeConversationRef,
  normalizeId64Input,
  parseAccessAttribute,
  parseAgreement,
  parseBoardMessage,
  parseConversationAdvance,
  parseApplication,
  parseConnect,
  parseBan,
  parseEntryMessage,
  parseEntryRemoved,
  parseInvitationCode,
  parseMarker,
  parseMonitorTransfer,
  parseMonitorUser,
  parseNewFile,
  parseServerEvent,
  parseSetting,
  parsePictureReady,
  parsePictureReceived,
  parsePicturesAttribute,
  parseProfile,
  parseStoredPage,
} from "./protocol.ts";
import {
  emptyAccountRights,
  encodeRightsChanges,
  parseRightsFromAttributes,
  type AccountRights,
  type RightChanges,
  type RightsState,
} from "./rights.ts";
import { normalizeRemotePath } from "./remote-path.ts";
import { parseStyleRanges } from "./style.ts";
import type {
  ApplicationInfo,
  ChatInfo,
  ClientIdentity,
  ClientInfo,
  ConnectInfo,
  EventGap,
  EventsOptions,
  EventsResult,
  FileEntry,
  FileStat,
  GroupAccount,
  HubEvent,
  ListResult,
  NewsItem,
  BoardInfo,
  BoardWriteResult,
  EntriesResult,
  BanInfo,
  EntryInfo,
  InvitationCodeInfo,
  MarkerInfo,
  MonitorSnapshot,
  MonitorUser,
  NewFilesResult,
  ServerEventLogResult,
  SettingInfo,
  SettingsListResult,
  SettingsSetResult,
  PictureInfo,
  PictureReady,
  ProfileInfo,
  ReactionInfo,
  RegistrationResult,
  ServerInfo,
  StoredPageInfo,
  TransferConnection,
  TransferInfo,
  TransferReady,
  TransferRequestOptions,
  UserAccount,
  UserInfo,
  WireAgreement,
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
  tag?: string;
  done?: boolean;
  doneResolve?: () => void;
  doneReject?: (error: Error) => void;
  donePromise?: Promise<void>;
}

interface FirstTransferReply {
  ready?: TransferReady;
  waiter?: TransferWaiter;
}

interface TaggedResult<T> {
  value?: T;
  attributes: ParsedAttributes;
  tag: string;
}

interface TaggedTransfer {
  mode: "get" | "put";
  path: string;
  normalizedPath: string;
  tag: string;
  onQueued?: (position: number) => void;
  waiter?: TransferWaiter;
  first?: { ready?: TransferReady; queued?: number };
  ended?: { code: number; attributes: ParsedAttributes };
  waiters: Array<{ resolve: (value: { code: number; attributes: ParsedAttributes }) => void; reject: (error: Error) => void }>;
  abandoned?: boolean;
  abandonTimer?: ReturnType<typeof setTimeout>;
}

interface PictureWaiter {
  resolve: (value: { picture: string; code: number; type?: string; width?: number; height?: number }) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
  cleanup: () => void;
}

function asWiredError(error: unknown, fallbackCode: string): WiredError {
  if (error instanceof WiredError) return error;
  return new WiredError(fallbackCode, toErrorMessage(error), { cause: error });
}

const OUTCOME_UNKNOWN_GUIDANCE: Readonly<Record<string, string>> = {
  SAY: "Call wired_events or wired_entries for conversation c1 with after=<last known entry id> to check whether the message was stored before retrying.",
  ME: "Call wired_events or wired_entries for conversation c1 with after=<last known entry id> to check whether the action was stored before retrying.",
  MSG: "Call wired_events to check whether the private message was delivered before retrying.",
  TOPIC: "Call wired_events (topic_changed) or wired_status to check the current topic before retrying.",
  WRITE: "Call wired_entries for the same conversation (b<board> or t<topic>) with after=<last known entry id>, or wired_events, to check whether the entry was stored before retrying.",
  EDIT: "Call wired_entries for the entry's conversation (or wired_events entry_changed) to verify the edit before retrying.",
  DELETEENTRY: "Call wired_entries for the conversation (or wired_events entry_removed) to verify deletion before retrying.",
  SEEN: "Call wired_entries action=markers or action=list to compare the read marker before retrying; SEEN only moves forward.",
  PRIVCHAT: "Call wired_status or wired_events to check whether the private chat was created before retrying.",
  INVITE: "Call wired_status or wired_events to check whether the invitation was sent before retrying.",
  JOIN: "Call wired_status or wired_rooms action=who to check whether you joined before retrying.",
  LEAVE: "Call wired_status to check whether you left the chat before retrying.",
  DECLINE: "Call wired_status or wired_events to check the invitation state before retrying.",
  KICK: "Check wired_status and wired_events to see whether the user was kicked before retrying.",
  BAN: "Call wired_bans action=list and wired_events to see whether the user was banned or only disconnected before retrying.",
  BROADCAST: "Check wired_events on another session/user to see whether the broadcast arrived before retrying.",
  CREATEBOARD: "Call wired_boards action=list to check whether the board exists before retrying.",
  EDITBOARD: "Call wired_boards action=list to check the board state before retrying.",
  DELETEBOARD: "Call wired_boards action=list to verify the board is gone before retrying.",
  CREATEUSER: "Call wired_accounts action=list_users or read_user to check whether the account exists before retrying.",
  EDITUSER: "Call wired_accounts action=read_user to check the account before retrying.",
  DELETEUSER: "Call wired_accounts action=list_users to verify the account is gone before retrying.",
  CREATEGROUP: "Call wired_accounts action=list_groups or read_group to check whether the group exists before retrying.",
  EDITGROUP: "Call wired_accounts action=read_group to check the group before retrying.",
  DELETEGROUP: "Call wired_accounts action=list_groups to verify the group is gone before retrying.",
  CREATECODE: "Call wired_codes action=list to check whether a new code appeared before retrying.",
  DELETECODE: "Call wired_codes action=list to verify the code is gone before retrying.",
  PASSWORD: "Do not resend with the old password blindly; check whether the new password works or ask the user before retrying.",
  PAGE: "Do not send the page again blindly; call wired_pages action=list where permitted or check with the sysop before retrying.",
  DELETEPAGE: "Call wired_pages action=list to verify the page was removed before retrying.",
  REGISTER: "Do not register twice; try logging in with the new account or check wired_accounts read_user before retrying.",
  FOLDER: "Call wired_list on the parent path to check whether the folder exists before retrying.",
  DELETE: "Call wired_stat on the remote path to verify whether it is gone before retrying.",
  MOVE: "Call wired_stat on the old and new paths to see which exists before retrying.",
  COMMENT: "Call wired_stat on the remote path to verify the comment before retrying.",
  TYPE: "Call wired_stat on the remote path to verify the type before retrying.",
  POST: "Call wired_news action=list to check whether the news entry exists before retrying.",
  CLEARNEWS: "Call wired_news action=list to see whether news was cleared before retrying.",
  NICK: "Call wired_status to check your current nick before retrying.",
  STATUS: "Call wired_status to check your current status before retrying.",
  ICON: "Call wired_status to check your current icon before retrying.",
  PUT: "Call wired_stat on the remote path to check whether the upload is present before retrying.",
  SETSETTINGS: "Call wired_settings action=list and wired_event_log group=settings to see whether the settings changed before retrying.",
  LIFTBAN: "Call wired_bans action=list to check whether the ban is gone before retrying.",
};

const CONNECTION_AMBIGUITY_CODES = ["CONNECTION_ERROR", "CONNECTION_LOST", "NOT_CONNECTED", "COMMAND_TIMEOUT"];

function ambiguousOutcomeError(commandName: string, error: WiredError): WiredError {
  const guidance = OUTCOME_UNKNOWN_GUIDANCE[commandName];
  if (!guidance) return error;
  if (!CONNECTION_AMBIGUITY_CODES.includes(String(error.code))) return error;
  return new WiredError(
    "OUTCOME_UNKNOWN",
    `${commandName} outcome unknown: the connection was lost or timed out after the command was sent; it may have been applied. ${guidance}`,
    {
      cause: error,
      details: {
        command: commandName,
        how_to_check: guidance,
        connection_error: { code: error.code, message: error.message },
      },
    },
  );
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

export class WiredClient<C extends WiredClientConfig = WiredClientConfig> {
  readonly config: C;
  readonly users = new Map<number, UserInfo>();
  readonly chats = new Map<number, ChatInfo>();
  readonly images = new Map<number, Buffer>();

  privileges?: Privileges;
  rights?: RightsState;
  agreement?: WireAgreement;
  serverInfo?: ServerInfo;
  selfUid?: number;
  lastSessionStart?: string;
  tlsMismatch?: { expected: string; actual: string };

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
  private nextTag = 1;
  private taggedTransfers = new Map<string, TaggedTransfer>();

  private desired: { nick: string; status: string; icon?: number; iconImageBase64?: string };
  private readonly versionString: string;
  private readonly log: WiredLogger;

  private eventSeq = 0;
  private eventLog: HubEvent[] = [];
  private lastDeliveredCursor = 0;
  private changeWaiters = new Set<() => void>();

  private transferWaiters: TransferWaiter[] = [];
  private pictureWaiters = new Map<string, PictureWaiter>();
  private connectionAbort = new AbortController();

  constructor(config: C, identity: ClientIdentity) {
    this.config = config;
    this.versionString = clientVersionString(identity);
    this.log = createLogger(identity.name, config.debug);
    this.desired = { nick: config.nick, status: config.status };
  }

  get phase(): ConnectionPhase {
    return this.state;
  }

  get isReady(): boolean {
    return this.state === "ready" && this.authenticated && this.socket !== undefined && !this.socket.destroyed;
  }

  get isExtended(): boolean {
    return this.agreement !== undefined;
  }

  hasCapability(name: string): boolean {
    return this.agreement?.capabilities[name] !== undefined;
  }

  capabilityVersion(name: string): number | undefined {
    return this.agreement?.capabilities[name];
  }

  hasCapabilityVersion(name: string, version: number): boolean {
    return (this.agreement?.capabilities[name] ?? 0) >= version;
  }

  requireCapabilityVersion(name: string, version: number): void {
    this.requireCapability(name);
    if (!this.hasCapabilityVersion(name, version)) {
      throw new WiredError(
        "CAPABILITY_UNAVAILABLE",
        `Server did not grant Wired 1.2 capability ${name} version ${version} or newer`,
      );
    }
  }

  get maxTextBytes(): number {
    return this.agreement?.parameters.text ?? MAX_TEXT_BYTES;
  }

  get maxCommandBytes(): number {
    return this.agreement?.parameters.command ?? 262144;
  }

  get lineLimit(): number | undefined {
    return this.agreement ? (this.agreement.parameters.lines ?? 1) : undefined;
  }

  get canUseTaggedCommands(): boolean {
    return this.isExtended && this.authenticated && this.socket !== undefined && !this.socket.destroyed;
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
      this.log.debug("Heartbeat failed", error);
    } finally {
      this.heartbeatInFlight = false;
    }
  }

  private async keepActive(): Promise<void> {
    if (!this.isReady) return;
    try {
      await this.refreshPrivileges(15000);
    } catch (error) {
      this.log.debug("Keep-active command failed", error);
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
      const authFailed = wiredError.serverCode === 510 || wiredError.serverCode === 511 || wiredError.serverCode === 545;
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

    this.agreement = undefined;
    this.rights = undefined;
    this.lastSessionStart = undefined;
    this.nextTag = 1;
    const frames: Buffer[] = [];
    // CLIENT must precede USER. A Wired 1.1/2.0 server ignores the second field.
    frames.push(encodeCommand("CLIENT", [this.versionString, EXTENSION_OFFER]));
    frames.push(encodeCommand("NICK", [this.desired.nick]));
    if (this.desired.icon !== undefined) {
      const iconArgs = [String(this.desired.icon)];
      if (this.desired.iconImageBase64 !== undefined) iconArgs.push(this.desired.iconImageBase64);
      frames.push(encodeCommand("ICON", iconArgs));
    }
    frames.push(encodeCommand("STATUS", [this.desired.status]));
    frames.push(encodeCommand("USER", [this.config.username]));
    frames.push(encodeCommand("PASS", [passwordToken(this.config.password)]));

    const login = this.armPending<number>("PASS", this.config.loginTimeoutMs, (msg, ctx) => {
      if (msg.id === 201) {
        const attributes = parseAttributes(msg.args, 1);
        if (attributes.values.last !== undefined) this.lastSessionStart = attributes.values.last;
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
    this.syncStoredPagesInBackground();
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
            this.log.debug("Ignoring unparseable wire frame");
            continue;
          }
          try {
            this.dispatch(msg);
          } catch (error) {
            this.log.debug(`Error handling message ${msg.id}`, error);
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
      this.log.debug("Control socket error", error);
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
    this.rights = undefined;
    this.agreement = undefined;
    this.serverInfo = undefined;
    this.selfUid = undefined;
    this.nextTag = 1;
    for (const transfer of this.taggedTransfers.values()) {
      clearTimeout(transfer.abandonTimer);
      for (const waiter of transfer.waiters) waiter.reject(error);
      transfer.waiter?.reject(error);
    }
    this.taggedTransfers.clear();
    for (const waiter of this.pictureWaiters.values()) {
      waiter.cleanup();
      waiter.reject(error);
    }
    this.pictureWaiters.clear();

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
              this.tlsMismatch = { expected: cfg.tls.fingerprintSha256, actual };
              throw new WiredError(
                "TLS_FINGERPRINT_MISMATCH",
                `Server certificate SHA-256 is ${actual}, expected ${cfg.tls.fingerprintSha256}`,
              );
            }
          }
          this.tlsMismatch = undefined;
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

  private allocateTag(): string {
    const tag = String(this.nextTag);
    this.nextTag = this.nextTag >= 999999999 ? 1 : this.nextTag + 1;
    return tag;
  }

  /**
   * Send a tagged command (must be called inside the command queue). Reply messages are handled by
   * `onMessage` (ctx.resolve only records the value; the command finishes at its 211). Messages not
   * consumed by onMessage continue to asynchronous event handling.
   */
  private async taggedNow<T>(
    commandName: string,
    args: string[],
    attributes?: OutgoingAttribute[],
    onMessage?: (msg: WireMessage, ctx: PendingContext<T>) => boolean,
    timeoutMs = this.config.commandTimeoutMs,
    tagOverride?: string,
  ): Promise<TaggedResult<T>> {
    this.requireAuthenticated();
    if (!this.isExtended) {
      throw new WiredError("EXTENSION_REQUIRED", "Tagged commands need a negotiated Wired 1.2 session");
    }
    const tag = tagOverride ?? this.allocateTag();
    let captured: T | undefined;
    let hasCaptured = false;
    let deferredError: Error | undefined;
    const handle = this.armPending<TaggedResult<T>>(
      `@${tag} ${commandName}`,
      timeoutMs,
      (msg, ctx) => {
        if (msg.id === 211) {
          if (msg.args[0] !== tag) return false;
          const codeText = msg.args[1] ?? "";
          const code = /^\d+$/.test(codeText) ? Number(codeText) : -1;
          const attributesParsed = parseAttributes(msg.args, 2);
          this.log.debug(`211 tag=${tag} command=${commandName} code=${codeText}`);
          if (deferredError) {
            ctx.reject(deferredError);
            return true;
          }
          if (code !== 0) {
            ctx.reject(WiredError.fromResult(code, attributesParsed));
            return true;
          }
          ctx.resolve({
            ...(hasCaptured ? { value: captured } : {}),
            attributes: attributesParsed,
            tag,
          });
          return true;
        }
        if (onMessage) {
          const proxy: PendingContext<T> = {
            resolve: (value: T) => {
              captured = value;
              hasCaptured = true;
            },
            reject: (error: Error) => {
              deferredError = error;
            },
          };
          const consumed = onMessage(msg, proxy);
          if (deferredError) {
            ctx.reject(deferredError);
            return true;
          }
          return consumed;
        }
        return false;
      },
      { autoError: false },
    );
    this.log.debug(`send @${tag} ${commandName} args=${args.length} attrs=${attributes?.length ?? 0}`);
    try {
      await this.writeRaw(encodeTaggedCommand(tag, commandName, args, attributes));
    } catch (error) {
      handle.reject(asWiredError(error, "CONNECTION_ERROR"));
    }
    try {
      return await handle.promise;
    } catch (error) {
      throw ambiguousOutcomeError(commandName, asWiredError(error, "COMMAND_ERROR"));
    }
  }

  /** Run a tagged command from normal async code; returns its value and 211 attributes. */
  private runTagged<T>(
    commandName: string,
    args: string[] = [],
    attributes?: OutgoingAttribute[],
    onMessage?: (msg: WireMessage, ctx: PendingContext<T>) => boolean,
    timeoutMs = this.config.commandTimeoutMs,
  ): Promise<TaggedResult<T>> {
    return this.enqueue(() => this.taggedNow<T>(commandName, args, attributes, onMessage, timeoutMs));
  }

  private command<T>(
    commandName: string,
    args: string[],
    onMessage: (msg: WireMessage, ctx: PendingContext<T>) => boolean,
    timeoutMs = this.config.commandTimeoutMs,
  ): Promise<T> {
    return this.enqueue(async () => {
      this.requireAuthenticated();
      if (this.isExtended) {
        const result = await this.taggedNow<T>(commandName, args, undefined, onMessage, timeoutMs);
        return result.value as T;
      }
      const handle = this.armPending<T>(commandName, timeoutMs, onMessage);
      try {
        await this.writeRaw(encodeCommand(commandName, args));
      } catch (error) {
        handle.reject(asWiredError(error, "CONNECTION_ERROR"));
      }
      try {
        return await handle.promise;
      } catch (error) {
        throw ambiguousOutcomeError(commandName, asWiredError(error, "COMMAND_ERROR"));
      }
    });
  }

  private async fenceNow(
    commandName: string,
    args: string[],
    attributes?: OutgoingAttribute[],
  ): Promise<void> {
    this.requireAuthenticated();
    if (this.isExtended) {
      await this.taggedNow<unknown>(commandName, args, attributes, undefined);
      return;
    }
    if (attributes && attributes.length > 0) {
      throw new WiredError("CAPABILITY_UNAVAILABLE", "Command attributes need a negotiated Wired 1.2 session");
    }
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
    try {
      await handle.promise;
    } catch (error) {
      throw ambiguousOutcomeError(commandName, asWiredError(error, "COMMAND_ERROR"));
    }
  }

  /** Execute a command that has no success reply; PING acts as an ordering fence (1.1) or a tag is used (1.2). */
  fence(commandName: string, args: string[] = [], attributes?: OutgoingAttribute[]): Promise<void> {
    return this.enqueue(() => this.fenceNow(commandName, args, attributes));
  }

  private dispatch(msg: WireMessage): void {
    if (msg.id === 400 || msg.id === 401 || msg.id === 405) {
      this.log.debug(`recv transfer msg ${msg.raw.slice(0, 240)} pending=${this.pending?.command ?? "none"}`);
    }
    if (msg.id === 404 && this.routePictureReply(msg)) return;
    if (this.pending) {
      if (this.pending.accept(msg)) return;
    }
    if (this.routeTransferReply(msg)) return;
    this.handleAsyncMessage(msg);
  }

  private routeTransferReply(msg: WireMessage): boolean {
    if (msg.id === 400 || msg.id === 401 || msg.id === 405) {
      const attrStart = msg.id === 400 || msg.id === 405 ? 3 : 2;
      const attributes = parseAttributes(msg.args, attrStart);
      const tag = attributes.values.tag;
      if (tag !== undefined) {
        const state = this.taggedTransfers.get(tag);
        if (state) {
          this.applyTaggedTransferReply(msg, state, attributes);
          return true;
        }
        return true;
      }
    }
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
      const ready = parseTransferReady(msg.args);
      if (waiter.cancelled) void this.releaseTransferTicket(ready.hash);
      else waiter.resolve(ready);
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

  private applyTaggedTransferReply(
    msg: WireMessage,
    state: TaggedTransfer,
    attributes: ParsedAttributes,
  ): void {
    if (state.abandoned) {
      if (msg.id === 400) {
        const ready = parseTransferReady(msg.args);
        this.clearTaggedTransfer(state.tag);
        void this.releaseTransferTicket(ready.hash);
      } else if (msg.id === 405) {
        this.clearTaggedTransfer(state.tag);
      }
      return;
    }
    if (msg.id === 401) {
      const position = numField(msg.args[1]);
      state.first = { ...(state.first ?? {}), queued: position };
      if (!state.waiter) {
        state.waiter = this.createTransferWaiter(state.path, state.mode, state.onQueued, false, state.tag);
      }
      state.waiter.queuePosition = position;
      if (!state.waiter.cancelled) state.waiter.onQueued?.(position);
      return;
    }
    if (msg.id === 400) {
      const ready = { ...parseTransferReady(msg.args), tag: state.tag };
      state.first = { ...(state.first ?? {}), ready };
      if (state.waiter) {
        const waiter = state.waiter;
        state.waiter = undefined;
        waiter.resolve(ready);
      }
      return;
    }
    if (msg.id === 405) {
      const rawCode = msg.args[2] ?? "";
      const code = /^\d+$/.test(rawCode) ? Number(rawCode) : 500;
      const ended = { code, attributes };
      state.ended = ended;
      if (state.waiter) {
        const waiter = state.waiter;
        state.waiter = undefined;
        if (code !== 0) waiter.reject(WiredError.fromResult(code, attributes));
        else waiter.reject(new WiredError("TRANSFER_FAILED", "Transfer ended before it started"));
      }
      const waiters = state.waiters;
      state.waiters = [];
      for (const waiter of waiters) {
        if (code === 0) waiter.resolve(ended);
        else waiter.reject(WiredError.fromResult(code, attributes));
      }
    }
  }

  private routePictureReply(msg: WireMessage): boolean {
    if (msg.id !== 404) return false;
    const received = parsePictureReceived(msg.args);
    if (!received) return false;
    const waiter = this.pictureWaiters.get(received.picture);
    if (!waiter) return false;
    this.pictureWaiters.delete(received.picture);
    waiter.cleanup();
    if (received.code !== 0) {
      waiter.reject(WiredError.fromResult(received.code, parseAttributes(msg.args, 2)));
    } else {
      waiter.resolve(received);
    }
    return true;
  }

  private handleAsyncMessage(msg: WireMessage): void {
    const args = msg.args;
    switch (msg.id) {
      case 200: {
        this.serverInfo = parseServerInfo(args);
        this.appendEvent("server_info", { server: this.serverInfo }, 200);
        return;
      }
      case 210: {
        let agreement: WireAgreement;
        try {
          agreement = parseAgreement(args);
        } catch (error) {
          const wired = asWiredError(error, "PROTOCOL_ERROR");
          this.lastSocketError = wired;
          if (this.socket && !this.socket.destroyed) this.socket.destroy();
          return;
        }
        const first = this.agreement === undefined;
        this.agreement = agreement;
        this.appendEvent(first ? "extensions" : "extensions_changed", {
          capabilities: agreement.capabilities,
          parameters: agreement.parameters,
        }, 210);
        return;
      }
      case 300:
      case 301: {
        const chat = numField(args[0]);
        const user = numField(args[1]);
        const message = args[2] ?? "";
        const attributes = parseAttributes(args, 3);
        const style = attributes.values.style;
        const styleRanges = style ? parseStyleRanges(message, style) : [];
        const id = attrId64(attributes, "id");
        const time = attributes.values.time;
        const reply = attrId64(attributes, "reply");
        const pictures = parsePicturesAttribute(attributes.values.pictures);
        const payload: Record<string, unknown> = {
          chat,
          user,
          message,
          ...(id !== undefined ? { id } : {}),
          ...(time !== undefined ? { time } : {}),
          ...(style !== undefined && style !== "" ? { style } : {}),
          ...(styleRanges.length > 0 ? { style_ranges: styleRanges } : {}),
          ...(reply !== undefined ? { reply } : {}),
          ...(pictures.length > 0 ? { pictures } : {}),
        };
        this.appendEvent(msg.id === 300 ? "chat" : "action", payload, msg.id);
        return;
      }
      case 302:
        this.applyPresence(args, true);
        return;
      case 303:
        this.applyLeave(args);
        return;
      case 304:
        this.applyStatusChange(args);
        return;
      case 305: {
        const message = args[1] ?? "";
        const attributes = parseAttributes(args, 2);
        const style = attributes.values.style;
        const styleRanges = style ? parseStyleRanges(message, style) : [];
        const pageId = attrId64(attributes, "id");
        const pictures = parsePicturesAttribute(attributes.values.pictures);
        const payload: Record<string, unknown> = {
          user: numField(args[0]),
          message,
          ...(attributes.values.time !== undefined ? { time: attributes.values.time } : {}),
          ...(style !== undefined && style !== "" ? { style } : {}),
          ...(styleRanges.length > 0 ? { style_ranges: styleRanges } : {}),
          ...(attrBoolean(attributes, "page") === true ? { page: true } : {}),
          ...(pageId !== undefined ? { id: pageId } : {}),
          ...(pictures.length > 0 ? { pictures } : {}),
        };
        this.appendEvent("private_message", payload, 305);
        return;
      }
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
        const attributes = parseAttributes(args, 6);
        const topicText = args[5] ?? "";
        const style = attributes.values.style;
        const styleRanges = style ? parseStyleRanges(topicText, style) : [];
        const id = attrId64(attributes, "id");
        const member = attrBoolean(attributes, "member");
        chatInfo.topic = topicText;
        chatInfo.topicNick = args[1] ?? "";
        chatInfo.topicLogin = args[2] ?? "";
        chatInfo.topicIp = args[3] ?? "";
        chatInfo.topicTime = args[4] ?? "";
        chatInfo.topicId = id;
        chatInfo.topicStyle = style;
        chatInfo.topicMember = member;
        chatInfo.topicStyles = styleRanges;
        this.appendEvent(
          "topic_changed",
          {
            chat,
            nick: chatInfo.topicNick,
            login: chatInfo.topicLogin,
            ip: chatInfo.topicIp,
            time: chatInfo.topicTime,
            topic: chatInfo.topic,
            ...(id !== undefined ? { id } : {}),
            ...(style !== undefined && style !== "" ? { style } : {}),
            ...(styleRanges.length > 0 ? { style_ranges: styleRanges } : {}),
            ...(member !== undefined ? { member } : {}),
          },
          341,
        );
        return;
      }
      case 350: {
        const entry = parseEntryMessage(args);
        if (entry) this.appendEvent("entry", { entry }, 350);
        return;
      }
      case 352: {
        const entry = parseEntryMessage(args);
        if (entry) this.appendEvent("entry_added", { entry }, 352);
        return;
      }
      case 353: {
        const entry = parseEntryMessage(args);
        if (entry) this.appendEvent("entry_changed", { entry }, 353);
        return;
      }
      case 354: {
        try {
          const removed = parseEntryRemoved(args);
          this.appendEvent("entry_removed", removed, 354);
        } catch (error) {
          this.log.debug("Malformed 354 entry removed", error);
        }
        return;
      }
      case 356: {
        try {
          const marker = parseMarker(args);
          this.appendEvent("read_marker", { ...marker }, 356);
        } catch (error) {
          this.log.debug("Malformed 356 read marker", error);
        }
        return;
      }
      case 357: {
        const conversation = args[0] ?? "";
        if (isConversationRef(conversation)) {
          this.appendEvent("entries_outdated", { conversation }, 357);
        }
        return;
      }
      case 355: {
        const id = args[0] ?? "";
        const emoji = args[1] ?? "";
        if (/^[1-9]\d{0,18}$/.test(id) && emoji) {
          const reaction: ReactionInfo = {
            id,
            emoji,
            add: args[2] === "1" || args[2]?.toLowerCase() === "true",
            nick: args[3] ?? "",
            login: args[4] ?? "",
            count: numField(args[5]),
          };
          this.appendEvent("reaction", { ...reaction }, 355);
        }
        return;
      }
      case 404: {
        const received = parsePictureReceived(args);
        if (received) this.appendEvent("picture_result", { picture: received }, 404);
        return;
      }
      case 641: {
        const application = parseApplication(args);
        if (application) this.appendEvent("application", { application }, 641);
        return;
      }
      case 651: {
        const setting = parseSetting(args);
        if (setting) this.appendEvent("setting_changed", { setting }, 651);
        return;
      }
      case 360: {
        const board = parseBoardMessage(args);
        if (board) this.appendEvent("board", { board }, 360);
        return;
      }
      case 361: {
        const board = parseBoardMessage(args);
        if (board) this.appendEvent("board_changed", { board }, 361);
        return;
      }
      case 362: {
        const board = args[0] ?? "";
        if (/^[1-9]\d{0,18}$/.test(board)) this.appendEvent("board_removed", { board }, 362);
        return;
      }
      case 380: {
        const page = parseStoredPage(args);
        if (page) this.appendEvent("stored_page", { page }, 380);
        return;
      }
      case 602: {
        const previousEffective = this.rights?.effective ?? [];
        this.privileges = parsePrivileges(args, 0);
        const attributes = parseAttributes(args, 23);
        const effective = parseRightsFromAttributes(attributes).effective;
        this.rights = { effective, settings: this.rights?.settings ?? {} };
        this.appendEvent("privileges_changed", { privileges: this.privileges, effective_rights: effective }, 602);
        if (!previousEffective.includes("answer-pages") && effective.includes("answer-pages")) {
          this.syncStoredPagesInBackground();
        }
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
    this.log.debug(`Unhandled or late message ${msg.id}`);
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
      ...(user.member !== undefined ? { member: user.member } : {}),
      ...(user.extended !== undefined ? { extended: user.extended } : {}),
    };
  }

  private parsePresence(args: string[], offset: number): { chat: number; user: UserInfo } | undefined {
    if (args.length < offset + 2) return undefined;
    const chat = numField(args[offset]);
    const uid = numField(args[offset + 1]);
    const attributes = parseAttributes(args, offset + 11);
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
    const member = attrBoolean(attributes, "member");
    if (member !== undefined) info.member = member;
    const extended = attrBoolean(attributes, "extended");
    if (extended !== undefined) info.extended = extended;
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
      if (this.isExtended) {
        try {
          await this.taggedNow<UserInfo[]>("WHO", [String(cid)], undefined, (msg) => {
            if (msg.id === 310) {
              const parsed = this.parsePresence(msg.args, 0);
              if (parsed && parsed.chat === cid) {
                collected.push(this.users.get(parsed.user.id) ?? parsed.user);
              }
              return true;
            }
            return msg.id === 311;
          });
        } catch (error) {
          if (error instanceof WiredError && Number(error.serverCode ?? error.code) === 540) return null;
          throw error;
        }
        const chat = this.ensureChat(cid);
        chat.members = new Set(collected.map((user) => user.id));
        return collected.map((user) => this.users.get(user.id) ?? user);
      }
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
          const attributes = parseAttributes(msg.args, 23);
          const effective = parseRightsFromAttributes(attributes).effective;
          this.privileges = parsed;
          this.rights = { effective, settings: this.rights?.settings ?? {} };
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
        const attributes = parseAttributes(args, 26);
        ctx.resolve({
          name: args[0] ?? name,
          password: args[1] ?? "",
          group: args[2] ?? "",
          privileges: parsePrivileges(args, 3),
          rights: parseRightsFromAttributes(attributes),
          ...(attributes.values.inviter !== undefined ? { inviter: attributes.values.inviter } : {}),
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
        const attributes = parseAttributes(args, 24);
        ctx.resolve({
          name: args[0] ?? name,
          privileges: parsePrivileges(args, 1),
          rights: parseRightsFromAttributes(attributes),
        });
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

  private requireCapability(name: string): void {
    if (!this.isExtended) {
      throw new WiredError("CAPABILITY_UNAVAILABLE", `Server does not support Wired 1.2 capability ${name}`);
    }
    if (!this.hasCapability(name)) {
      throw new WiredError("CAPABILITY_UNAVAILABLE", `Server did not grant Wired 1.2 capability ${name}`);
    }
  }

  private assertNoCapabilityAttributes(attributes?: OutgoingAttribute[]): void {
    if (attributes && attributes.length > 0 && !this.isExtended) {
      throw new WiredError("CAPABILITY_UNAVAILABLE", "Command attributes need a negotiated Wired 1.2 session");
    }
  }

  async sendChat(
    chatId: number,
    message: string,
    kind: "say" | "me" = "say",
    attributes: OutgoingAttribute[] = [],
  ): Promise<{ accepted: boolean; id?: string }> {
    this.assertNoCapabilityAttributes(attributes);
    if (!this.isExtended) {
      await this.fence(kind === "me" ? "ME" : "SAY", [String(chatId), message]);
      return { accepted: true };
    }
    const result = await this.runTagged<unknown>(
      kind === "me" ? "ME" : "SAY",
      [String(chatId), message],
      attributes.length > 0 ? attributes : undefined,
    );
    const id = attrId64(result.attributes, "id");
    return { accepted: true, ...(id !== undefined ? { id } : {}) };
  }

  async sendPrivate(
    userId: number,
    message: string,
    attributes: OutgoingAttribute[] = [],
  ): Promise<{ accepted: boolean }> {
    this.assertNoCapabilityAttributes(attributes);
    if (!this.isExtended) {
      await this.fence("MSG", [String(userId), message]);
      return { accepted: true };
    }
    await this.runTagged<unknown>("MSG", [String(userId), message], attributes.length > 0 ? attributes : undefined);
    return { accepted: true };
  }

  async setTopic(
    chatId: number,
    topic: string,
    attributes: OutgoingAttribute[] = [],
  ): Promise<{ accepted: boolean; id?: string }> {
    this.assertNoCapabilityAttributes(attributes);
    if (!this.isExtended) {
      await this.fence("TOPIC", [String(chatId), topic]);
      return { accepted: true };
    }
    const result = await this.runTagged<unknown>(
      "TOPIC",
      [String(chatId), topic],
      attributes.length > 0 ? attributes : undefined,
    );
    const id = attrId64(result.attributes, "id");
    return { accepted: true, ...(id !== undefined ? { id } : {}) };
  }

  async entries(
    conversationInput: string,
    options?: { after?: string; before?: string; limit?: number; sort?: "last" },
  ): Promise<EntriesResult> {
    this.requireCapability("entries");
    const conversation = normalizeConversationRef(conversationInput);
    const attributes: OutgoingAttribute[] = [];
    if (options?.after !== undefined) {
      if (!/^(0|[1-9]\d{0,18})$/.test(options.after)) throw new WiredError("INVALID_ARGUMENT", "after must be 0 or an entry id");
      attributes.push(["after", options.after]);
    }
    if (options?.before !== undefined) {
      if (!/^[1-9]\d{0,18}$/.test(options.before)) throw new WiredError("INVALID_ARGUMENT", "before must be an entry id");
      attributes.push(["before", options.before]);
    }
    if (options?.limit !== undefined) {
      if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 200) {
        throw new WiredError("INVALID_ARGUMENT", "limit must be between 1 and 200");
      }
      attributes.push(["limit", String(options.limit)]);
    }
    if (options?.sort !== undefined) {
      if (options.sort !== "last") throw new WiredError("INVALID_ARGUMENT", "sort must be last");
      attributes.push(["sort", "last"]);
    }
    const collected: EntryInfo[] = [];
    const result = await this.runTagged<EntryInfo[]>(
      "ENTRIES",
      [conversation],
      attributes.length > 0 ? attributes : undefined,
      (msg, ctx) => {
        if (msg.id === 350) {
          const entry = parseEntryMessage(msg.args);
          if (entry) collected.push(entry);
          return true;
        }
        return false;
      },
      Math.max(this.config.commandTimeoutMs, 120000),
    );
    return {
      conversation,
      entries: collected,
      more: attrBoolean(result.attributes, "more") === true,
    };
  }

  async markers(): Promise<MarkerInfo[]> {
    this.requireCapability("entries");
    const markers: MarkerInfo[] = [];
    await this.runTagged<MarkerInfo[]>("MARKERS", [], undefined, (msg) => {
      if (msg.id === 356) {
        try {
          markers.push(parseMarker(msg.args));
        } catch (error) {
          this.log.debug("Ignoring malformed 356", error);
        }
        return true;
      }
      return false;
    });
    return markers;
  }

  async seen(conversationInput: string, idInput: string | number): Promise<void> {
    this.requireCapability("entries");
    const conversation = normalizeConversationRef(conversationInput);
    const id = idInput === 0 || idInput === "0" ? "0" : normalizeId64Input(idInput, "id");
    await this.runTagged<unknown>("SEEN", [conversation, id]);
  }

  async editEntry(
    idInput: string | number,
    text: string,
    attributes: OutgoingAttribute[] = [],
  ): Promise<EntryInfo | undefined> {
    this.requireCapability("change");
    const id = normalizeId64Input(idInput, "id");
    let changed: EntryInfo | undefined;
    await this.runTagged<unknown>(
      "EDIT",
      [id, text],
      attributes.length > 0 ? attributes : undefined,
      (msg) => {
        if (msg.id === 353) {
          const entry = parseEntryMessage(msg.args);
          if (entry) changed = entry;
          // Leave event delivery to the asynchronous event stream as well.
          return false;
        }
        return false;
      },
    );
    return changed;
  }

  async deleteEntry(idInput: string | number, tree = false): Promise<void> {
    this.requireCapability("change");
    const id = normalizeId64Input(idInput, "id");
    await this.runTagged<unknown>(
      "DELETEENTRY",
      [id],
      tree ? [["tree", "1"]] : undefined,
    );
  }

  async boards(): Promise<BoardInfo[]> {
    this.requireCapability("boards");
    const result: BoardInfo[] = [];
    await this.runTagged<BoardInfo[]>("BOARDS", [], undefined, (msg) => {
      if (msg.id === 360) {
        const board = parseBoardMessage(msg.args);
        if (board) result.push(board);
        return true;
      }
      return false;
    });
    return result;
  }

  async createBoard(
    name: string,
    attributes: OutgoingAttribute[] = [],
  ): Promise<{ id?: string; board?: BoardInfo }> {
    this.requireCapability("boards");
    let board: BoardInfo | undefined;
    const result = await this.runTagged<unknown>("CREATEBOARD", [name], attributes, (msg) => {
      if (msg.id === 361) {
        const parsed = parseBoardMessage(msg.args);
        if (parsed) board = parsed;
        return false;
      }
      return false;
    });
    const id = attrId64(result.attributes, "id");
    return { ...(id !== undefined ? { id } : {}), ...(board !== undefined ? { board } : {}) };
  }

  async editBoard(
    idInput: string | number,
    attributes: OutgoingAttribute[] = [],
  ): Promise<{ board?: BoardInfo }> {
    this.requireCapability("boards");
    const id = normalizeId64Input(idInput, "board_id");
    let board: BoardInfo | undefined;
    await this.runTagged<unknown>("EDITBOARD", [id], attributes, (msg) => {
      if (msg.id === 361) {
        const parsed = parseBoardMessage(msg.args);
        if (parsed) board = parsed;
        return false;
      }
      return false;
    });
    return board !== undefined ? { board } : {};
  }

  async deleteBoard(idInput: string | number): Promise<void> {
    this.requireCapability("boards");
    const id = normalizeId64Input(idInput, "board_id");
    await this.runTagged<unknown>("DELETEBOARD", [id]);
  }

  async writeBoard(
    conversationInput: string,
    text: string,
    attributes: OutgoingAttribute[] = [],
  ): Promise<BoardWriteResult> {
    this.requireCapability("boards");
    const conversation = normalizeConversationRef(conversationInput);
    if (!conversation.startsWith("b") && !conversation.startsWith("t")) {
      throw new WiredError("INVALID_ARGUMENT", "WRITE needs a board (b<id>) or topic (t<id>) conversation");
    }
    let captured: EntryInfo | undefined;
    const result = await this.runTagged<unknown>("WRITE", [conversation, text], attributes, (msg) => {
      if (msg.id === 352) {
        const entry = parseEntryMessage(msg.args);
        if (entry) captured = entry;
        return false;
      }
      return false;
    });
    const id = attrId64(result.attributes, "id") ?? captured?.id;
    return {
      accepted: true,
      conversation,
      ...(captured !== undefined ? { entry: captured } : {}),
      ...(id !== undefined ? { id } : {}),
    };
  }

  async react(idInput: string | number, emoji: string, add: boolean): Promise<void> {
    this.requireCapabilityVersion("change", 2);
    const id = normalizeId64Input(idInput, "id");
    await this.runTagged<unknown>("REACT", [id, emoji, add ? "1" : "0"]);
  }

  async reactions(idInput: string | number): Promise<ReactionInfo[]> {
    this.requireCapabilityVersion("change", 2);
    const id = normalizeId64Input(idInput, "id");
    const result: ReactionInfo[] = [];
    await this.runTagged<ReactionInfo[]>("REACTIONS", [id], undefined, (msg) => {
      if (msg.id === 355) {
        const args = msg.args;
        if (args[0] && args[1]) {
          result.push({
            id: args[0],
            emoji: args[1],
            add: args[2] === "1" || args[2]?.toLowerCase() === "true",
            nick: args[3] ?? "",
            login: args[4] ?? "",
            count: numField(args[5]),
          });
        }
        return true;
      }
      return false;
    });
    return result;
  }

  async getProfile(login: string): Promise<ProfileInfo> {
    this.requireCapability("profile");
    let profile: ProfileInfo | undefined;
    await this.runTagged<unknown>("PROFILE", [login], undefined, (msg, ctx) => {
      if (msg.id === 371) {
        const parsed = parseProfile(msg.args);
        if (parsed) {
          profile = parsed;
          ctx.resolve(parsed);
        }
        return true;
      }
      return false;
    });
    if (!profile) throw new WiredError("PROTOCOL_ERROR", "Server did not return a profile");
    return profile;
  }

  async setProfile(attributes: OutgoingAttribute[]): Promise<void> {
    this.requireCapability("profile");
    await this.runTagged<unknown>("SETPROFILE", [], attributes);
  }

  async connects(limit?: number): Promise<ConnectInfo[]> {
    this.requireCapability("profile");
    const attributes: OutgoingAttribute[] = [];
    if (limit !== undefined) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
        throw new WiredError("INVALID_ARGUMENT", "limit must be between 1 and 200");
      }
      attributes.push(["limit", String(limit)]);
    }
    const result: ConnectInfo[] = [];
    await this.runTagged<ConnectInfo[]>("CONNECTS", [], attributes.length > 0 ? attributes : undefined, (msg) => {
      if (msg.id === 370) {
        const parsed = parseConnect(msg.args);
        if (parsed) result.push(parsed);
        return true;
      }
      return false;
    });
    return result;
  }

  async newFiles(
    since: string,
    options?: { before?: string; limit?: number },
  ): Promise<NewFilesResult> {
    this.requireCapability("files");
    const attributes: OutgoingAttribute[] = [];
    if (options?.before !== undefined) {
      if (!/^[1-9]\d{0,18}$/.test(options.before)) throw new WiredError("INVALID_ARGUMENT", "before must be a file id");
      attributes.push(["before", options.before]);
    }
    if (options?.limit !== undefined) {
      if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 1000) {
        throw new WiredError("INVALID_ARGUMENT", "limit must be between 1 and 1000");
      }
      attributes.push(["limit", String(options.limit)]);
    }
    const files: NewFilesResult["files"] = [];
    const result = await this.runTagged<unknown>(
      "NEWFILES",
      [since],
      attributes.length > 0 ? attributes : undefined,
      (msg) => {
        if (msg.id === 420) {
          const parsed = parseNewFile(msg.args);
          if (parsed) {
            parsed.typeName = FILE_TYPE_NAMES[parsed.type] ?? "unknown";
            files.push(parsed);
          }
          return true;
        }
        return false;
      },
      Math.max(this.config.commandTimeoutMs, 120000),
    );
    return { files, more: attrBoolean(result.attributes, "more") === true };
  }

  async settings(): Promise<SettingsListResult> {
    this.requireCapability("settings");
    const settings: SettingInfo[] = [];
    const result = await this.runTagged<unknown>("SETTINGS", [], undefined, (msg) => {
      if (msg.id === 650) {
        const parsed = parseSetting(msg.args);
        if (parsed) settings.push(parsed);
        return true;
      }
      return false;
    });
    const file = result.attributes.values.file;
    return { settings, ...(file !== undefined ? { file } : {}) };
  }

  async setSettings(changes: Record<string, string>): Promise<SettingsSetResult> {
    this.requireCapability("settings");
    const entries = Object.entries(changes);
    if (entries.length === 0) throw new WiredError("INVALID_ARGUMENT", "Provide at least one setting to change");
    const attributes: OutgoingAttribute[] = entries.map(([name, value]) => [name, value]);
    const changed: SettingInfo[] = [];
    const result = await this.runTagged<unknown>("SETSETTINGS", [], attributes, (msg) => {
      if (msg.id === 651) {
        const parsed = parseSetting(msg.args);
        if (parsed) changed.push(parsed);
        return true;
      }
      return false;
    });
    const file = result.attributes.values.file;
    return { changed, ...(file !== undefined ? { file } : {}) };
  }

  async monitor(): Promise<MonitorSnapshot> {
    this.requireCapability("monitor");
    const users: MonitorUser[] = [];
    const byId = new Map<number, MonitorUser>();
    const result = await this.runTagged<unknown>("MONITOR", [], undefined, (msg) => {
      if (msg.id === 660) {
        const parsed = parseMonitorUser(msg.args);
        if (parsed) {
          users.push(parsed);
          byId.set(parsed.uid, parsed);
        }
        return true;
      }
      if (msg.id === 661) {
        const parsed = parseMonitorTransfer(msg.args);
        if (parsed) {
          let owner = byId.get(parsed.uid);
          if (!owner) {
            owner = { uid: parsed.uid, login_time: "", active: "", version: "", transfers: [] };
            byId.set(parsed.uid, owner);
            users.push(owner);
          }
          owner.transfers.push(parsed);
        }
        return true;
      }
      return false;
    });
    const attributes = result.attributes;
    const numberAttr = (key: string): number | undefined => {
      const value = attributes.values[key];
      if (value === undefined || !/^\d+$/.test(value)) return undefined;
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : undefined;
    };
    const since = attributes.values.since;
    const logins = numberAttr("logins");
    const downloads = numberAttr("downloads");
    const uploads = numberAttr("uploads");
    const sent = numberAttr("sent");
    const received = numberAttr("received");
    return {
      users,
      ...(since !== undefined ? { since } : {}),
      ...(logins !== undefined ? { logins } : {}),
      ...(downloads !== undefined ? { downloads } : {}),
      ...(uploads !== undefined ? { uploads } : {}),
      ...(sent !== undefined ? { sent } : {}),
      ...(received !== undefined ? { received } : {}),
    };
  }

  async bans(): Promise<BanInfo[]> {
    this.requireCapability("monitor");
    const bans: BanInfo[] = [];
    await this.runTagged<unknown>("BANS", [], undefined, (msg) => {
      if (msg.id === 662) {
        const parsed = parseBan(msg.args);
        if (parsed) bans.push(parsed);
        return true;
      }
      return false;
    });
    return bans;
  }

  async liftBan(idInput: string | number): Promise<void> {
    this.requireCapability("monitor");
    const id = normalizeId64Input(idInput, "ban_id");
    await this.runTagged<unknown>("LIFTBAN", [id]);
  }

  async ban(userId: number, reason: string): Promise<{ banned?: boolean }> {
    if (!this.isExtended) {
      await this.fence("BAN", [String(Math.trunc(userId)), reason]);
      return {};
    }
    const result = await this.runTagged<unknown>("BAN", [String(Math.trunc(userId)), reason]);
    const banned = attrBoolean(result.attributes, "banned");
    return banned !== undefined ? { banned } : {};
  }

  async serverEventLog(options?: {
    after?: string;
    before?: string;
    limit?: number;
    group?: string;
    login?: string;
    search?: string;
  }): Promise<ServerEventLogResult> {
    this.requireCapability("events");
    const attributes: OutgoingAttribute[] = [];
    if (options?.after !== undefined) {
      if (!/^(0|[1-9]\d{0,18})$/.test(options.after)) {
        throw new WiredError("INVALID_ARGUMENT", "after must be an event id or 0");
      }
      attributes.push(["after", options.after]);
    }
    if (options?.before !== undefined) {
      if (!/^[1-9]\d{0,18}$/.test(options.before)) {
        throw new WiredError("INVALID_ARGUMENT", "before must be an event id");
      }
      attributes.push(["before", options.before]);
    }
    if (options?.limit !== undefined) {
      if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 200) {
        throw new WiredError("INVALID_ARGUMENT", "limit must be between 1 and 200");
      }
      attributes.push(["limit", String(options.limit)]);
    }
    if (options?.group !== undefined) attributes.push(["group", options.group]);
    if (options?.login !== undefined) attributes.push(["login", options.login]);
    if (options?.search !== undefined) attributes.push(["search", options.search]);
    const events: ServerEventLogResult["events"] = [];
    const result = await this.runTagged<unknown>(
      "EVENTS",
      [],
      attributes.length > 0 ? attributes : undefined,
      (msg) => {
        if (msg.id === 670) {
          const parsed = parseServerEvent(msg.args);
          if (parsed) events.push(parsed);
          return true;
        }
        return false;
      },
    );
    const more = attrBoolean(result.attributes, "more") === true;
    const kept = attrNumber(result.attributes, "kept");
    return { events, more, ...(kept !== undefined ? { kept } : {}) };
  }

  async listApplications(): Promise<ApplicationInfo[]> {
    this.requireCapabilityVersion("account", 2);
    const result: ApplicationInfo[] = [];
    await this.runTagged<ApplicationInfo[]>("APPLICATIONS", [], undefined, (msg) => {
      if (msg.id === 640) {
        const parsed = parseApplication(msg.args);
        if (parsed) result.push(parsed);
        return true;
      }
      return false;
    });
    return result;
  }

  async decideApplication(login: string, approve: boolean): Promise<void> {
    this.requireCapabilityVersion("account", 2);
    await this.runTagged<unknown>("DECIDE", [login, approve ? "1" : "0"]);
  }

  private waitForPictureReceived(
    pictureId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ picture: string; code: number; type?: string; width?: number; height?: number }> {
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let settled = false;
      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        signal?.removeEventListener("abort", onAbort);
      };
      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        cleanup();
        this.pictureWaiters.delete(pictureId);
        fn();
      };
      const onAbort = (): void => finish(() => reject(cancelledError()));
      const waiter: PictureWaiter = {
        resolve: (value) => finish(() => resolve(value)),
        reject: (error) => finish(() => reject(error)),
        cleanup,
      };
      if (signal?.aborted) {
        finish(() => reject(cancelledError()));
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(
        () => finish(() => reject(new WiredError("PICTURE_TIMEOUT", "Timed out waiting for picture upload result"))),
        timeoutMs,
      );
      this.pictureWaiters.set(pictureId, waiter);
    });
  }

  async attachPicture(name: string, data: Buffer, signal?: AbortSignal): Promise<{
    picture: string;
    type?: string;
    size: number;
    name?: string;
    width?: number;
    height?: number;
  }> {
    this.requireCapability("pictures");
    if (data.length === 0) throw new WiredError("INVALID_ARGUMENT", "Picture is empty");
    let ready: PictureReady | undefined;
    await this.runTagged<unknown>("ATTACH", [name, String(data.length)], undefined, (msg, ctx) => {
      if (msg.id === 403) {
        const parsed = parsePictureReady(msg.args);
        if (parsed) {
          ready = parsed;
          ctx.resolve(parsed);
        }
        return true;
      }
      return false;
    });
    if (!ready) throw new WiredError("PROTOCOL_ERROR", "Server did not return picture upload key");
    const waiter = this.waitForPictureReceived(
      ready.picture,
      Math.max(30000, this.config.transferIdleTimeoutMs),
      signal,
    );
    let conn: TransferConnection | undefined;
    try {
      conn = await this.openTransferConnection(ready.hash, signal);
      const socket = conn.socket;
      socket.setTimeout(this.config.transferIdleTimeoutMs, () => {
        socket.destroy(new WiredError("TRANSFER_TIMEOUT", "Picture upload timed out"));
      });
      await new Promise<void>((resolve, reject) => {
        if (socket.destroyed) {
          reject(new WiredError("TRANSFER_FAILED", "Transfer connection closed"));
          return;
        }
        const onError = (error: Error): void => {
          socket.removeListener("error", onError);
          reject(new WiredError("TRANSFER_FAILED", `Picture upload failed: ${error.message}`, { cause: error }));
        };
        socket.once("error", onError);
        socket.write(data, (error?: Error | null) => {
          socket.removeListener("error", onError);
          if (error) reject(new WiredError("TRANSFER_FAILED", `Picture upload failed: ${error.message}`, { cause: error }));
          else resolve();
        });
      });
      socket.end();
      const received = await waiter;
      return {
        picture: ready.picture,
        ...(received.type !== undefined ? { type: received.type } : {}),
        size: data.length,
        ...(ready.name !== undefined ? { name: ready.name } : {}),
        ...(received.width !== undefined ? { width: received.width } : {}),
        ...(received.height !== undefined ? { height: received.height } : {}),
      };
    } catch (error) {
      const pending = this.pictureWaiters.get(ready.picture);
      if (pending) {
        this.pictureWaiters.delete(ready.picture);
        pending.reject(asWiredError(error, "PICTURE_FAILED"));
      }
      throw asWiredError(error, "PICTURE_FAILED");
    } finally {
      conn?.dispose();
      if (conn && !conn.socket.destroyed) conn.socket.destroy();
    }
  }

  async getPicture(idInput: string | number, signal?: AbortSignal): Promise<{ picture: PictureReady; bytes: Buffer }> {
    this.requireCapability("pictures");
    const id = normalizeId64Input(idInput, "picture_id");
    let ready: PictureReady | undefined;
    await this.runTagged<unknown>("PICTURE", [id], undefined, (msg, ctx) => {
      if (msg.id === 403) {
        const parsed = parsePictureReady(msg.args);
        if (parsed) {
          ready = parsed;
          ctx.resolve(parsed);
        }
        return true;
      }
      return false;
    });
    if (!ready) throw new WiredError("PROTOCOL_ERROR", "Server did not return picture transfer key");
    const conn = await this.openTransferConnection(ready.hash, signal);
    const socket = conn.socket;
    const chunks: Buffer[] = [];
    let received = 0;
    const onAbort = (): void => {
      socket.destroy();
    };
    if (conn.signal.aborted) onAbort();
    else conn.signal.addEventListener("abort", onAbort, { once: true });
    socket.setTimeout(this.config.transferIdleTimeoutMs, () => {
      socket.destroy(new WiredError("TRANSFER_TIMEOUT", "Picture download timed out"));
    });
    try {
      for await (const raw of socket as AsyncIterable<Buffer | string>) {
        const chunk = typeof raw === "string" ? Buffer.from(raw) : raw;
        received += chunk.length;
        if (ready.size !== undefined && received > ready.size) {
          throw new WiredError("TRANSFER_SIZE_MISMATCH", `Picture download exceeded expected ${ready.size} bytes`);
        }
        chunks.push(chunk);
      }
      if (conn.signal.aborted) throw new WiredError("CANCELLED", "Picture download cancelled");
      if (ready.size !== undefined && received !== ready.size) {
        throw new WiredError(
          "TRANSFER_INCOMPLETE",
          `Picture download ended after ${received} of ${ready.size} bytes`,
          { details: { expected: ready.size, received } },
        );
      }
      return { picture: ready, bytes: Buffer.concat(chunks) };
    } catch (error) {
      if (error instanceof WiredError) throw error;
      throw new WiredError("TRANSFER_FAILED", `Picture download failed: ${toErrorMessage(error)}`, { cause: error });
    } finally {
      conn.signal.removeEventListener("abort", onAbort);
      socket.setTimeout(0);
      conn.dispose();
      if (!socket.destroyed) socket.destroy();
    }
  }

  async listCodes(): Promise<InvitationCodeInfo[]> {
    this.requireCapability("account");
    const codes: InvitationCodeInfo[] = [];
    await this.runTagged<InvitationCodeInfo[]>("CODES", [], undefined, (msg) => {
      if (msg.id === 630) {
        const code = parseInvitationCode(msg.args);
        if (code) codes.push(code);
        return true;
      }
      return false;
    });
    return codes;
  }

  async createCode(options?: { expires?: string; note?: string }): Promise<InvitationCodeInfo> {
    this.requireCapability("account");
    const attributes: OutgoingAttribute[] = [];
    if (options?.expires !== undefined) attributes.push(["expires", options.expires]);
    if (options?.note !== undefined) attributes.push(["note", options.note]);
    let created: InvitationCodeInfo | undefined;
    await this.runTagged<unknown>("CREATECODE", [], attributes.length > 0 ? attributes : undefined, (msg) => {
      if (msg.id === 630) {
        const code = parseInvitationCode(msg.args);
        if (code) created = code;
        return true;
      }
      return false;
    });
    if (!created) throw new WiredError("PROTOCOL_ERROR", "Server did not return an invitation code");
    return created;
  }

  async deleteCode(idInput: string | number): Promise<void> {
    this.requireCapability("account");
    const id = normalizeId64Input(idInput, "code_id");
    await this.runTagged<unknown>("DELETECODE", [id]);
  }

  async changePassword(oldPassword: string, newPassword: string): Promise<void> {
    this.requireCapability("account");
    await this.runTagged<unknown>("PASSWORD", [passwordToken(oldPassword), passwordToken(newPassword)]);
  }

  async sendPage(message: string): Promise<{ accepted: boolean; stored: boolean; active: boolean }> {
    this.requireCapability("page");
    const result = await this.runTagged<unknown>("PAGE", [message]);
    return {
      accepted: true,
      stored: attrBoolean(result.attributes, "stored") ?? false,
      active: attrBoolean(result.attributes, "active") ?? false,
    };
  }

  /** Wired 1.2 section 10.5: clients with answer-pages fetch stored pages after login and when 602 grants the right. */
  private syncStoredPagesInBackground(): void {
    if (
      this.state !== "ready" ||
      !this.isExtended ||
      !this.hasCapability("page") ||
      !this.rights?.effective.includes("answer-pages")
    ) {
      return;
    }
    void this.listPages().catch((error) => {
      this.log.debug("Background PAGES refresh failed", error);
    });
  }

  async listPages(): Promise<StoredPageInfo[]> {
    this.requireCapability("page");
    const pages: StoredPageInfo[] = [];
    await this.runTagged<StoredPageInfo[]>("PAGES", [], undefined, (msg) => {
      if (msg.id === 380) {
        const page = parseStoredPage(msg.args);
        if (page) pages.push(page);
        return true;
      }
      return false;
    });
    return pages;
  }

  async deletePage(idInput: string | number): Promise<void> {
    this.requireCapability("page");
    const id = normalizeId64Input(idInput, "page_id");
    try {
      await this.runTagged<unknown>("DELETEPAGE", [id]);
    } catch (error) {
      // Wired 1.2 section 10.5: a 540 on DELETEPAGE means the page is already gone.
      if (error instanceof WiredError && (error.serverCode === 540 || error.code === 540)) return;
      throw error;
    }
  }

  /**
   * Register an account on a fresh connection before logging in. Does not disturb the main session.
   */
  async registerAccount(login: string, password: string, code?: string, text?: string): Promise<RegistrationResult> {
    const socket = await this.openTls(this.config.port, this.config.connectTimeoutMs);
    const decoder = new FrameDecoder();
    const frames: WireMessage[] = [];
    let wake: (() => void) | undefined;
    let failure: Error | undefined;
    socket.on("data", (chunk: Buffer) => {
      try {
        for (const frame of decoder.push(chunk)) {
          const message = parseWireMessage(frame);
          if (message) frames.push(message);
        }
      } catch (error) {
        failure = asWiredError(error, "PROTOCOL_ERROR");
      }
      const current = wake;
      wake = undefined;
      current?.();
    });
    socket.on("error", (error: Error) => {
      failure = asWiredError(error, "CONNECTION_ERROR");
      const current = wake;
      wake = undefined;
      current?.();
    });
    socket.on("close", () => {
      failure ??= new WiredError("CONNECTION_LOST", "Server closed the registration connection");
      const current = wake;
      wake = undefined;
      current?.();
    });
    const receive = async (timeoutMs: number): Promise<WireMessage> => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const next = frames.shift();
        if (next) return next;
        if (failure) throw failure;
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new WiredError("COMMAND_TIMEOUT", "Registration command timed out");
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            if (wake === onWake) wake = undefined;
            resolve();
          }, remaining);
          const onWake = (): void => {
            clearTimeout(timer);
            resolve();
          };
          wake = onWake;
        });
      }
    };
    try {
      await this.writeSocket(socket, encodeCommand("HELLO"));
      for (;;) {
        const message = await receive(this.config.loginTimeoutMs);
        if (message.id === 200) break;
        if (message.id >= 500 && message.id < 600) throw WiredError.fromServer(message.id, message.args);
      }
      await this.writeSocket(
        socket,
        Buffer.concat([
          encodeCommand("CLIENT", [this.versionString, EXTENSION_OFFER]),
          encodeCommand("PING"),
        ]),
      );
      let agreement: WireAgreement | undefined;
      for (;;) {
        const message = await receive(this.config.loginTimeoutMs);
        if (message.id === 210) {
          agreement = parseAgreement(message.args);
        } else if (message.id === 202) {
          break;
        } else if (message.id >= 500 && message.id < 600) {
          throw WiredError.fromServer(message.id, message.args);
        }
      }
      if (!agreement || agreement.capabilities.account === undefined) {
        throw new WiredError("CAPABILITY_UNAVAILABLE", "Server did not grant Wired 1.2 account capability");
      }
      if (text !== undefined && (agreement.capabilities.account ?? 0) < 2) {
        throw new WiredError("CAPABILITY_UNAVAILABLE", "REGISTER text needs Wired 1.2 account version 2");
      }
      const attributes: OutgoingAttribute[] = [];
      if (code !== undefined && code !== "") attributes.push(["code", code]);
      if (text !== undefined) attributes.push(["text", text]);
      await this.writeSocket(
        socket,
        encodeTaggedCommand(
          "1",
          "REGISTER",
          [login, passwordToken(password)],
          attributes.length > 0 ? attributes : undefined,
        ),
      );
      for (;;) {
        const message = await receive(this.config.commandTimeoutMs);
        if (message.id === 211 && message.args[0] === "1") {
          const codeValue = Number(message.args[1]);
          const resultAttributes = parseAttributes(message.args, 2);
          if (codeValue !== 0) throw WiredError.fromResult(codeValue, resultAttributes);
          const waiting = attrBoolean(resultAttributes, "waiting");
          return { registered: waiting !== true, login, ...(waiting === true ? { waiting: true } : {}) };
        }
        if (message.id === 510 || message.id === 514 || message.id === 543 || message.id === 544) {
          throw WiredError.fromServer(message.id, message.args);
        }
      }
    } finally {
      socket.removeAllListeners();
      socket.on("error", () => {});
      socket.destroy();
    }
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

  /** Replace a mismatched pinned certificate after explicit user confirmation. */
  async trustCertificate(fingerprint: string): Promise<{ persisted_to: string }> {
    const mismatch = this.tlsMismatch;
    if (!mismatch) {
      throw new WiredError("NO_CERTIFICATE_MISMATCH", "There is no pending TLS certificate mismatch to accept");
    }
    if (fingerprint.toLowerCase() !== mismatch.actual) {
      throw new WiredError(
        "FINGERPRINT_MISMATCH",
        `Provided fingerprint does not match the server certificate (${mismatch.actual})`,
      );
    }
    const persistedTo = persistTlsFingerprint(this.config, mismatch.actual);
    this.config.tls.fingerprintSha256 = mismatch.actual;
    this.tlsMismatch = undefined;
    this.lastError = undefined;
    this.lastErrorInfo = undefined;
    await this.reconnect();
    return { persisted_to: persistedTo };
  }

  statusSnapshot() {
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
      last_session_start: this.lastSessionStart ?? null,
    };
    const chats = [...this.chats.values()].map((chat) => ({
      id: chat.id,
      topic: chat.topic ?? null,
      topic_id: chat.topicId ?? null,
      topic_style: chat.topicStyle && chat.topicStyle !== "" ? chat.topicStyle : null,
      topic_style_ranges: chat.topicStyles && chat.topicStyles.length > 0 ? chat.topicStyles : undefined,
      topic_member: chat.topicMember ?? null,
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
        tls_mismatch: this.tlsMismatch ?? null,
        heartbeat_ms: this.config.heartbeatMs,
        keep_active_ms: this.config.keepActiveMs,
      },
      server: this.serverInfo ?? null,
      self: selfSummary,
      privileges: this.privileges ?? null,
      protocol: {
        version: this.agreement?.parameters.protocol ?? "1.1",
        extended: this.isExtended,
        ...(this.agreement
          ? {
              framework: this.agreement.framework,
              draft: this.agreement.draft,
              capabilities: this.agreement.capabilities,
              parameters: this.agreement.parameters,
            }
          : {}),
      },
      rights: this.rights ?? null,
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
    if (this.isExtended && this.hasCapability("transfers")) {
      return await this.requestTaggedTransfer(mode, args, path, options);
    }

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
          if (reply.ready) void this.releaseTransferTicket(reply.ready.hash);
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

  private createTransferWaiter(
    path: string,
    mode: "get" | "put",
    onQueued?: (position: number) => void,
    register = true,
    tag?: string,
  ): TransferWaiter {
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
      ...(tag !== undefined ? { tag } : {}),
    };
    if (register) this.transferWaiters.push(waiter);
    return waiter;
  }

  private async requestTaggedTransfer(
    mode: "get" | "put",
    args: string[],
    path: string,
    options: TransferRequestOptions,
  ): Promise<TransferReady> {
    const signal = options.signal;
    let usedTag: string | undefined;
    const first = await this.enqueue(async (): Promise<{ ready?: TransferReady; waiter?: TransferWaiter; cancelled?: boolean }> => {
      this.requireAuthenticated();
      const tag = this.allocateTag();
      usedTag = tag;
      const state: TaggedTransfer = {
        mode,
        path,
        normalizedPath: path,
        tag,
        onQueued: options.onQueued,
        waiters: [],
      };
      const waiter = this.createTransferWaiter(path, mode, options.onQueued, false, tag);
      state.waiter = waiter;
      this.taggedTransfers.set(tag, state);
      let aborted = signal?.aborted ?? false;
      const onAbort = (): void => {
        aborted = true;
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        await this.taggedNow<unknown>(
          mode === "get" ? "GET" : "PUT",
          args,
          undefined,
          (msg) => {
            if (msg.id === 400 || msg.id === 401 || msg.id === 405) {
              const attrStart = msg.id === 400 || msg.id === 405 ? 3 : 2;
              const attributes = parseAttributes(msg.args, attrStart);
              if (attributes.values.tag !== tag) return false;
              this.applyTaggedTransferReply(msg, state, attributes);
              return true;
            }
            return false;
          },
          this.config.commandTimeoutMs,
          tag,
        );
        if (aborted) {
          waiter.cancelled = true;
          return { waiter, cancelled: true };
        }
        if (state.first?.ready) return { ready: state.first.ready };
        if (state.waiter) return { waiter: state.waiter };
        // 400/401 may follow its 211; keep the waiter and let dispatch resolve it.
        return { waiter };
      } catch (error) {
        const state = this.taggedTransfers.get(tag);
        if (state) {
          if (error instanceof WiredError && error.serverCode !== undefined) this.clearTaggedTransfer(tag);
          else await this.abandonTaggedTransfer(tag, state);
        }
        waiter.reject(asWiredError(error, "TRANSFER_FAILED"));
        throw error;
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    });

    if (first.cancelled) {
      if (usedTag) {
        const state = this.taggedTransfers.get(usedTag);
        if (state) await this.abandonTaggedTransfer(usedTag, state);
      }
      throw cancelledError();
    }
    if (first.ready) return first.ready;
    if (!first.waiter) throw new WiredError("INTERNAL_ERROR", "Transfer request completed without a reply");
    try {
      return await this.awaitTransferWaiter(first.waiter, signal);
    } catch (error) {
      if (usedTag) {
        const state = this.taggedTransfers.get(usedTag);
        if (state) await this.abandonTaggedTransfer(usedTag, state);
      }
      throw error;
    }
  }

  private clearTaggedTransfer(tag: string): void {
    const state = this.taggedTransfers.get(tag);
    if (!state) return;
    clearTimeout(state.abandonTimer);
    this.taggedTransfers.delete(tag);
  }

  private async abandonTaggedTransfer(tag: string, state: TaggedTransfer): Promise<void> {
    const ready = state.first?.ready;
    if (ready?.hash) {
      this.clearTaggedTransfer(tag);
      await this.releaseTransferTicket(ready.hash);
      return;
    }
    if (state.ended) {
      this.clearTaggedTransfer(tag);
      return;
    }
    if (state.abandoned) return;
    state.abandoned = true;
    const timer = setTimeout(() => {
      if (this.taggedTransfers.get(tag) === state) this.clearTaggedTransfer(tag);
    }, 15 * 60_000);
    timer.unref?.();
    state.abandonTimer = timer;
  }

  /** Give back a 400/401 transfer ticket we will not use so the path is released immediately. */
  async releaseTransferTicket(hash: string, tag?: string): Promise<void> {
    if (tag) this.clearTaggedTransfer(tag);
    if (!hash || !this.authenticated || !this.socket || this.socket.destroyed) return;
    let socket: TLSSocket | undefined;
    try {
      socket = await this.openTls(this.config.transferPort, Math.min(this.config.connectTimeoutMs, 3000));
      await this.writeSocket(socket, encodeCommand("TRANSFER", [hash]));
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = (): void => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          socket?.destroy();
          finish();
        }, 250);
        timer.unref?.();
        socket?.once("close", finish);
        socket?.end();
      });
    } catch (error) {
      this.log.debug(`release transfer ticket failed: ${toErrorMessage(error)}`);
    } finally {
      if (socket && !socket.destroyed) socket.destroy();
    }
  }

  /** Wait for the 405 Transfer Ended of a tagged transfer, if the server granted transfers. */
  async waitForTransferEnd(tag: string | undefined, signal?: AbortSignal, timeoutMs?: number): Promise<void> {
    if (!tag) return;
    const state = this.taggedTransfers.get(tag);
    if (!state) return;
    if (state.ended) {
      const ended = state.ended;
      this.taggedTransfers.delete(tag);
      if (ended.code !== 0) throw WiredError.fromResult(ended.code, ended.attributes);
      return;
    }
    const waitMs = timeoutMs ?? Math.max(30000, this.config.transferIdleTimeoutMs);
    await new Promise<void>((resolve, reject) => {
      let done = false;
      const finish = (error?: Error): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        const index = state.waiters.indexOf(entry);
        if (index !== -1) state.waiters.splice(index, 1);
        if (error && state.ended) this.clearTaggedTransfer(tag);
        if (error) reject(error);
        else resolve();
      };
      const onAbort = (): void => finish(cancelledError());
      const entry = {
        resolve: () => {
          this.taggedTransfers.delete(tag);
          finish();
        },
        reject: (error: Error) => finish(error),
      };
      const timer = setTimeout(
        () => finish(new WiredError("TRANSFER_TIMEOUT", `Timed out waiting for transfer end of ${tag}`)),
        waitMs,
      );
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
        return;
      }
      state.waiters.push(entry);
      if (state.ended) {
        const ended = state.ended;
        if (ended.code !== 0) entry.reject(WiredError.fromResult(ended.code, ended.attributes));
        else entry.resolve();
      }
    });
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

function explainTlsError(error: Error, cfg: WiredClientConfig): WiredError {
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
