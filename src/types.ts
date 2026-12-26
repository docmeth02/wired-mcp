import type { TLSSocket } from "node:tls";
import type { Privileges } from "./privileges.ts";

export interface ServerInfo {
  appVersion: string;
  protocolVersion: string;
  name: string;
  description: string;
  startTime: string;
  filesCount: number;
  filesSize: number;
}

export interface TransferInfo {
  path: string;
  transferred: number;
  size: number;
  speed: number;
}

export interface UserInfo {
  id: number;
  nick?: string;
  login?: string;
  ip?: string;
  host?: string;
  idle?: boolean;
  admin?: boolean;
  icon?: number;
  status?: string;
  hasImage?: boolean;
}

export interface ClientInfo extends UserInfo {
  clientVersion?: string;
  cipherName?: string;
  cipherBits?: number;
  loginTime?: string;
  idleTime?: string;
  downloads?: TransferInfo[];
  uploads?: TransferInfo[];
}

export interface ChatInfo {
  id: number;
  topic?: string;
  topicNick?: string;
  topicLogin?: string;
  topicIp?: string;
  topicTime?: string;
  members: Set<number>;
}

export interface FileEntry {
  path: string;
  type: number;
  typeName: string;
  size: number;
  created: string;
  modified: string;
}

export interface FileStat extends FileEntry {
  checksum?: string;
  comment?: string;
}

export interface ListResult {
  path: string;
  entries: FileEntry[];
  free: number;
}

export interface NewsItem {
  nick: string;
  time: string;
  post: string;
}

export interface UserAccount {
  name: string;
  password: string;
  group: string;
  privileges: Privileges;
}

export interface GroupAccount {
  name: string;
  privileges: Privileges;
}

export interface TransferReady {
  path: string;
  offset: number;
  hash: string;
}

export interface HubEvent {
  seq: number;
  at: string;
  type: string;
  code?: number;
  [key: string]: unknown;
}

export interface EventGap {
  from: number;
  to: number;
}

export interface EventsResult {
  events: HubEvent[];
  next_cursor: number;
  latest_cursor: number;
  gap?: EventGap;
}

export interface EventsOptions {
  since?: number;
  waitMs?: number;
  limit?: number;
  types?: string[];
  chatId?: number;
  signal?: AbortSignal;
}

export interface TransferRequestOptions {
  path: string;
  offset?: number;
  size?: number;
  checksum?: string;
  signal?: AbortSignal;
  onQueued?: (position: number) => void;
}

export interface TransferConnection {
  socket: TLSSocket;
  signal: AbortSignal;
  dispose: () => void;
}
