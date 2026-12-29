import type { TLSSocket } from "node:tls";
import type { Privileges } from "./privileges.ts";
import type { AccountRights } from "./rights.ts";
import type { StyleRange } from "./style.ts";

/** Application identity sent to the server in the CLIENT command and used as the log prefix. */
export interface ClientIdentity {
  name: string;
  version: string;
}

export interface ServerInfo {
  appVersion: string;
  protocolVersion: string;
  name: string;
  description: string;
  startTime: string;
  filesCount: number;
  filesSize: number;
}

export interface AgreementParameters {
  protocol: string;
  command: number;
  text: number;
  register?: string;
  store?: string;
  history?: number;
  latest?: number;
  edit?: number;
  time?: string;
  lines?: number;
  styles?: number;
  pictures?: number;
  "picture-size"?: number;
  reactions?: number;
  "image-size"?: number;
  [key: string]: string | number | undefined;
}

export interface WireAgreement {
  framework: string;
  draft: string;
  capabilities: Record<string, number>;
  parameters: AgreementParameters;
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
  member?: boolean;
  extended?: boolean;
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
  topicId?: string;
  topicStyle?: string;
  topicMember?: boolean;
  topicStyles?: StyleRange[];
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
  rights?: AccountRights;
  inviter?: string;
}

export interface GroupAccount {
  name: string;
  privileges: Privileges;
  rights?: AccountRights;
}

export interface TransferReady {
  path: string;
  offset: number;
  hash: string;
  tag?: string;
}

export interface PictureInfo {
  id: string;
  type?: string;
  size?: number;
  name?: string;
  path?: string;
  width?: number;
  height?: number;
}

export interface ReactionSummary {
  emoji: string;
  count: number;
  own?: boolean;
}

export interface ReactionInfo {
  id: string;
  emoji: string;
  add: boolean;
  nick: string;
  login: string;
  count: number;
}

export interface PictureReady {
  picture: string;
  hash: string;
  type?: string;
  size?: number;
  name?: string;
  width?: number;
  height?: number;
}

export interface PictureReceived {
  picture: string;
  type?: string;
  width?: number;
  height?: number;
}

export interface EntryInfo {
  conversation: string;
  id: string;
  type: string;
  time: string;
  nick: string;
  login: string;
  text: string;
  member?: boolean;
  style?: string;
  style_ranges?: StyleRange[];
  reply?: string;
  title?: string;
  edited?: string;
  deleted?: boolean;
  replies?: number;
  last?: string;
  last_nick?: string;
  last_time?: string;
  unread?: number;
  board?: string;
  pictures?: PictureInfo[];
  reactions?: ReactionSummary[];
}

export interface ConnectInfo {
  time: string;
  nick: string;
  login: string;
  member?: boolean;
}

export interface ProfileLink {
  name: string;
  address: string;
}

export interface ProfileInfo {
  login: string;
  text?: string;
  style?: string;
  style_ranges?: StyleRange[];
  image_base64?: string;
  image_bytes?: number;
  links?: ProfileLink[];
  since?: string;
  seen?: string;
  hidden?: boolean;
}

export interface ApplicationInfo {
  login: string;
  date: string;
  text: string;
  ip?: string;
}

export interface NewFileInfo extends FileEntry {
  id: string;
  found: string;
}

export interface NewFilesResult {
  files: NewFileInfo[];
  more: boolean;
}

export interface AccessGrant {
  kind: "user" | "group";
  name: string;
  read?: boolean | null;
  topics?: boolean | null;
  replies?: boolean | null;
}

export interface BoardInfo {
  id: string;
  name: string;
  about?: string;
  bulletin?: boolean;
  news?: boolean;
  public?: boolean;
  write?: boolean;
  answer?: boolean;
  position?: number;
  topics?: number;
  last?: string;
  unread?: number;
  closed?: boolean;
  access?: AccessGrant[];
}

export interface MarkerInfo {
  conversation: string;
  id: string;
  unread: number;
}

export interface InvitationCodeInfo {
  id: string;
  creator: string;
  created: string;
  expires: string;
  note?: string;
  code?: string;
}

export interface StoredPageInfo {
  id: string;
  time: string;
  nick: string;
  login: string;
  message: string;
  member?: boolean;
}

export interface EntriesResult {
  conversation: string;
  entries: EntryInfo[];
  more: boolean;
}

export interface BoardWriteResult {
  accepted: boolean;
  conversation: string;
  entry?: EntryInfo;
  id?: string;
}

export interface RegistrationResult {
  registered: boolean;
  login?: string;
  waiting?: boolean;
}

export interface SettingInfo {
  name: string;
  value: string;
  default?: string;
  fixed?: boolean;
}

export interface SettingsListResult {
  settings: SettingInfo[];
  file?: string;
}

export interface SettingsSetResult {
  changed: SettingInfo[];
  file?: string;
}

export interface MonitorTransfer {
  uid: number;
  upload: boolean;
  path: string;
  size: number;
  state: string;
  position?: number;
  transferred?: number;
  speed?: number;
}

export interface MonitorUser {
  uid: number;
  login_time: string;
  active: string;
  version: string;
  transfers: MonitorTransfer[];
}

export interface MonitorSnapshot {
  users: MonitorUser[];
  since?: string;
  logins?: number;
  downloads?: number;
  uploads?: number;
  sent?: number;
  received?: number;
}

export interface BanInfo {
  id: string;
  time: string;
  until: string;
  user?: string;
  user_nick?: string;
  member?: boolean;
  nick?: string;
  login?: string;
  reason?: string;
  ip?: string;
}

export interface ServerEventInfo {
  id: string;
  time: string;
  event: string;
  attributes: Record<string, string>;
}

export interface ServerEventLogResult {
  events: ServerEventInfo[];
  more: boolean;
  kept?: number;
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
