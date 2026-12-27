export const EOT = 0x04;
export const FS = 0x1c;
export const GS = 0x1d;
export const RS = 0x1e;

export const EOT_CHAR = "\x04";
export const FS_CHAR = "\x1c";
export const GS_CHAR = "\x1d";
export const RS_CHAR = "\x1e";

export const APP_NAME = "wired-mcp";
export const APP_VERSION = "0.1.1";

/** Server rejects a frame once its input buffer reaches 262144 bytes. */
export const MAX_OUTBOUND_FRAME = 262143;
/** Incoming control frames are capped defensively; server output is limited well below this. */
export const MAX_INBOUND_FRAME = 4 * 1024 * 1024;
/** Server limit for chat/personal text (WD_COMMANDS_MAX_TEXT). */
export const MAX_TEXT_BYTES = 65536;

export const PUBLIC_CHAT = 1;
export const CHECKSUM_SIZE = 1048576;

export const PRIVILEGE_NAMES = [
  "get-user-info",
  "broadcast",
  "post-news",
  "clear-news",
  "download",
  "upload",
  "upload-anywhere",
  "create-folders",
  "alter-files",
  "delete-files",
  "view-dropboxes",
  "create-accounts",
  "edit-accounts",
  "delete-accounts",
  "elevate-privileges",
  "kick-users",
  "ban-users",
  "cannot-be-kicked",
  "download-speed",
  "upload-speed",
  "download-limit",
  "upload-limit",
  "change-topic",
] as const;

export type PrivilegeName = (typeof PRIVILEGE_NAMES)[number];

export const NUMBER_PRIVILEGES: Record<PrivilegeName, true | undefined> = {
  "get-user-info": undefined,
  "broadcast": undefined,
  "post-news": undefined,
  "clear-news": undefined,
  "download": undefined,
  "upload": undefined,
  "upload-anywhere": undefined,
  "create-folders": undefined,
  "alter-files": undefined,
  "delete-files": undefined,
  "view-dropboxes": undefined,
  "create-accounts": undefined,
  "edit-accounts": undefined,
  "delete-accounts": undefined,
  "elevate-privileges": undefined,
  "kick-users": undefined,
  "ban-users": undefined,
  "cannot-be-kicked": undefined,
  "download-speed": true,
  "upload-speed": true,
  "download-limit": true,
  "upload-limit": true,
  "change-topic": undefined,
};

export const ERROR_NAMES: Record<number, string> = {
  500: "Command Failed",
  501: "Command Not Recognized",
  502: "Command Not Implemented",
  503: "Syntax Error",
  510: "Login Failed",
  511: "Banned",
  512: "Client Not Found",
  513: "Account Not Found",
  514: "Account Exists",
  515: "Cannot Be Disconnected",
  516: "Permission Denied",
  520: "File or Directory Not Found",
  521: "File or Directory Exists",
  522: "Checksum Mismatch",
  523: "Queue Limit Exceeded",
  540: "Not Found",
  541: "Too Many Requests",
  542: "Content Refused",
  543: "Invalid Invitation",
  544: "Registration Closed",
  545: "Waiting For Approval",
  546: "Too Late",
};

export const FILE_TYPE_NAMES: Record<number, string> = {
  0: "file",
  1: "directory",
  2: "uploads",
  3: "dropbox",
};
