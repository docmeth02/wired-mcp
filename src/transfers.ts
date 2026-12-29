import { createReadStream, createWriteStream } from "node:fs";
import { lstat, rename } from "node:fs/promises";
import { once } from "node:events";
import type { TLSSocket } from "node:tls";
import { CHECKSUM_SIZE } from "./constants.ts";
import type { WiredClient } from "./client.ts";
import { wiredChecksumForFile } from "./checksum.ts";
import { WiredError, toErrorMessage } from "./errors.ts";
import type { LocalSandbox } from "./local-files.ts";
import { normalizeRemotePath, remoteBasename } from "./remote-path.ts";
import type { TransferConnection } from "./types.ts";

export interface TransferProgress {
  phase: "queued" | "downloading" | "uploading" | "verifying";
  transferred: number;
  total: number;
  position?: number;
  message?: string;
}

type ProgressCallback = (progress: TransferProgress) => void;

export interface DownloadOptions {
  path: string;
  dest?: string;
  overwrite?: boolean;
  restart?: boolean;
  signal?: AbortSignal;
  onProgress?: ProgressCallback;
}

export interface DownloadResult {
  path: string;
  local_path: string;
  relative_path: string;
  size: number;
  checksum: string;
  checksum_verified: boolean;
  resumed_from: number;
  bytes_received: number;
  already_complete: boolean;
  elapsed_ms: number;
}

export interface UploadOptions {
  localPath: string;
  remotePath: string;
  signal?: AbortSignal;
  onProgress?: ProgressCallback;
}

export interface UploadResult {
  path: string;
  local_path: string;
  size: number;
  checksum: string;
  checksum_verified: boolean;
  resumed_from: number;
  bytes_sent: number;
  elapsed_ms: number;
}

function transferSignalError(signal: AbortSignal): WiredError {
  const reason = signal.reason;
  if (reason instanceof WiredError) return reason;
  if (reason instanceof Error) return new WiredError("CANCELLED", reason.message, { cause: reason });
  return new WiredError("CANCELLED", "Transfer cancelled");
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof WiredError) throw signal.reason;
  throw new WiredError("CANCELLED", "Operation cancelled");
}

async function fileSizeOrZero(filePath: string): Promise<number> {
  try {
    const st = await lstat(filePath);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

async function writeChunk(socket: TLSSocket, chunk: Buffer): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    if (socket.destroyed) {
      reject(new WiredError("TRANSFER_FAILED", "Transfer connection closed"));
      return;
    }
    let settled = false;
    const onError = (error: Error): void => {
      if (settled) return;
      settled = true;
      socket.removeListener("error", onError);
      reject(new WiredError("TRANSFER_FAILED", `Transfer connection error: ${error.message}`, { cause: error }));
    };
    socket.once("error", onError);
    socket.write(chunk, (error?: Error | null) => {
      if (settled) return;
      settled = true;
      socket.removeListener("error", onError);
      if (error) reject(new WiredError("TRANSFER_FAILED", `Transfer write failed: ${error.message}`, { cause: error }));
      else resolve();
    });
  });
}

async function waitForSocketClose(socket: TLSSocket, timeoutMs: number, signal: AbortSignal): Promise<void> {
  if (socket.destroyed) return;
  await new Promise<void>((resolve, reject) => {
    let done = false;
    const finish = (error?: Error): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.removeListener("close", onClose);
      socket.removeListener("error", onError);
      signal.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve();
    };
    const onClose = (): void => finish();
    const onError = (error: Error): void =>
      finish(new WiredError("TRANSFER_FAILED", `Transfer connection error: ${error.message}`, { cause: error }));
    const onAbort = (): void => finish(transferSignalError(signal));
    const timer = setTimeout(
      () => finish(new WiredError("TRANSFER_TIMEOUT", "Timed out waiting for server to finish the transfer")),
      timeoutMs,
    );
    socket.once("close", onClose);
    socket.once("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

async function finishWriteStream(stream: ReturnType<typeof createWriteStream>): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    stream.once("error", reject);
    stream.end(() => resolve());
  });
}

export async function downloadFile(
  client: WiredClient,
  sandbox: LocalSandbox,
  options: DownloadOptions,
): Promise<DownloadResult> {
  const remotePath = normalizeRemotePath(options.path);
  const signal = options.signal;
  throwIfAborted(signal);
  const started = performance.now();
  const progress = (p: TransferProgress): void => options.onProgress?.(p);

  const stat = await client.stat(remotePath);
  if (stat.type !== 0) {
    throw new WiredError("NOT_A_FILE", `Remote path is not a regular file (type: ${stat.typeName}): ${stat.path}`);
  }
  const total = stat.size;
  const destInput = options.dest?.trim() || remoteBasename(remotePath);
  const target = await sandbox.downloadTarget(destInput, options.overwrite === true);

  let offset = 0;
  let existingPartSize = await fileSizeOrZero(target.partPath);
  let alreadyComplete = false;

  if (existingPartSize > 0 && options.restart !== true) {
    if (existingPartSize > total) {
      existingPartSize = 0;
    } else if (existingPartSize === total) {
      const local = await wiredChecksumForFile(target.partPath);
      if (!stat.checksum || local.checksum === stat.checksum) alreadyComplete = true;
      else existingPartSize = 0;
    } else if (existingPartSize >= CHECKSUM_SIZE) {
      const local = await wiredChecksumForFile(target.partPath);
      if (!stat.checksum || local.checksum === stat.checksum) offset = existingPartSize;
      else existingPartSize = 0;
    } else {
      existingPartSize = 0;
    }
  }

  if (alreadyComplete) {
    progress({ phase: "verifying", transferred: total, total, message: "Verifying existing partial download" });
    await rename(target.partPath, target.finalPath);
    progress({ phase: "verifying", transferred: total, total, message: "Already complete" });
    return {
      path: remotePath,
      local_path: target.finalPath,
      relative_path: target.relativePath,
      size: total,
      checksum: stat.checksum ?? "",
      checksum_verified: stat.checksum !== undefined && stat.checksum !== "",
      resumed_from: total,
      bytes_received: 0,
      already_complete: true,
      elapsed_ms: Math.round(performance.now() - started),
    };
  }

  progress({ phase: "queued", transferred: offset, total, position: 0, message: "Requesting download" });
  const ready = await client.requestTransfer("get", {
    path: remotePath,
    offset,
    signal,
    onQueued: (position) => progress({ phase: "queued", transferred: offset, total, position, message: `Queued at position ${position}` }),
  });
  if (signal?.aborted) {
    await client.releaseTransferTicket(ready.hash, ready.tag);
    throw transferSignalError(signal);
  }
  if (ready.offset !== offset) {
    await client.releaseTransferTicket(ready.hash, ready.tag);
    throw new WiredError(
      "TRANSFER_OFFSET_MISMATCH",
      `Server started download at offset ${ready.offset}, expected ${offset}`,
      { details: { server_offset: ready.offset, requested_offset: offset } },
    );
  }

  let conn: TransferConnection;
  try {
    conn = await client.openTransferConnection(ready.hash, signal);
  } catch (error) {
    await client.releaseTransferTicket(ready.hash, ready.tag);
    if (signal?.aborted) throw transferSignalError(signal);
    throw error;
  }
  const socket = conn.socket;
  let received = 0;
  let timedOut = false;
  let writeError: Error | undefined;
  const writeStream = createWriteStream(target.partPath, {
    flags: offset === 0 ? "w" : "r+",
    ...(offset > 0 ? { start: offset } : {}),
  });
  writeStream.on("error", (error: Error) => {
    writeError = error;
    socket.destroy(error);
  });
  const onAbort = (): void => {
    socket.destroy();
  };
  if (conn.signal.aborted) onAbort();
  else conn.signal.addEventListener("abort", onAbort, { once: true });
  socket.setTimeout(client.config.transferIdleTimeoutMs, () => {
    timedOut = true;
    socket.destroy(new Error("Transfer idle timeout"));
  });

  let lastProgress = 0;
  try {
    for await (const raw of socket as AsyncIterable<Buffer | string>) {
      const chunk = typeof raw === "string" ? Buffer.from(raw) : raw;
      received += chunk.length;
      if (received > total - offset) {
        throw new WiredError(
          "TRANSFER_SIZE_MISMATCH",
          `Server sent ${offset + received} bytes, more than expected ${total}`,
        );
      }
      if (!writeStream.write(chunk)) {
        await once(writeStream, "drain");
      }
      const now = performance.now();
      if (now - lastProgress >= 200) {
        lastProgress = now;
        progress({
          phase: "downloading",
          transferred: offset + received,
          total,
          message: `Downloaded ${offset + received}/${total} bytes`,
        });
      }
    }
    if (writeError) throw writeError;
    if (timedOut) throw new WiredError("TRANSFER_TIMEOUT", "Download timed out due to inactivity");
    if (conn.signal.aborted) throw transferSignalError(conn.signal);
    await finishWriteStream(writeStream);
    if (writeError) throw writeError;
    if (received !== total - offset) {
      throw new WiredError(
        "TRANSFER_INCOMPLETE",
        `Connection closed after ${offset + received} of ${total} bytes; partial file kept for resume`,
        { details: { expected: total, received: offset + received, local_part: target.partPath } },
      );
    }
  } catch (error) {
    writeStream.destroy();
    if (conn.signal.aborted) throw transferSignalError(conn.signal);
    if (error instanceof WiredError) throw error;
    throw new WiredError("TRANSFER_FAILED", `Download failed: ${toErrorMessage(error)}`, { cause: error });
  } finally {
    conn.signal.removeEventListener("abort", onAbort);
    socket.setTimeout(0);
    conn.dispose();
    if (!socket.destroyed) socket.destroy();
  }
  await client.waitForTransferEnd(ready.tag, signal);

  progress({ phase: "verifying", transferred: total, total, message: "Verifying checksum" });
  const local = await wiredChecksumForFile(target.partPath);
  const expectedChecksum = stat.checksum ?? "";
  if (expectedChecksum && local.checksum !== expectedChecksum) {
    throw new WiredError(
      "CHECKSUM_MISMATCH",
      `Downloaded first-${CHECKSUM_SIZE}-byte checksum ${local.checksum} does not match server checksum ${expectedChecksum}; partial kept at ${target.partPath}`,
      { details: { expected: expectedChecksum, actual: local.checksum, local_part: target.partPath } },
    );
  }
  throwIfAborted(signal);
  await rename(target.partPath, target.finalPath);
  progress({ phase: "verifying", transferred: total, total, message: "Complete" });
  return {
    path: remotePath,
    local_path: target.finalPath,
    relative_path: target.relativePath,
    size: total,
    checksum: expectedChecksum,
    checksum_verified: expectedChecksum !== "",
    resumed_from: offset,
    bytes_received: received,
    already_complete: false,
    elapsed_ms: Math.round(performance.now() - started),
  };
}

export async function uploadFile(
  client: WiredClient,
  sandbox: LocalSandbox,
  options: UploadOptions,
): Promise<UploadResult> {
  const remotePath = normalizeRemotePath(options.remotePath);
  const signal = options.signal;
  throwIfAborted(signal);
  const started = performance.now();
  const progress = (p: TransferProgress): void => options.onProgress?.(p);

  const local = await sandbox.existingFile(options.localPath);
  const checksum = await wiredChecksumForFile(local.realPath);
  const size = checksum.size;
  if (size !== local.size) {
    throw new WiredError("LOCAL_FILE_CHANGED", `Local file size changed while preparing upload: ${options.localPath}`);
  }

  progress({ phase: "queued", transferred: 0, total: size, position: 0, message: "Requesting upload" });
  const ready = await client.requestTransfer("put", {
    path: remotePath,
    size,
    checksum: checksum.checksum,
    signal,
    onQueued: (position) => progress({ phase: "queued", transferred: 0, total: size, position, message: `Queued at position ${position}` }),
  });
  if (signal?.aborted) {
    await client.releaseTransferTicket(ready.hash, ready.tag);
    throw transferSignalError(signal);
  }
  if (!Number.isInteger(ready.offset) || ready.offset < 0 || ready.offset > size) {
    await client.releaseTransferTicket(ready.hash, ready.tag);
    throw new WiredError("TRANSFER_OFFSET_MISMATCH", `Server returned invalid upload offset ${ready.offset} for size ${size}`);
  }
  const offset = ready.offset;

  let conn: TransferConnection;
  try {
    conn = await client.openTransferConnection(ready.hash, signal);
  } catch (error) {
    await client.releaseTransferTicket(ready.hash, ready.tag);
    if (signal?.aborted) throw transferSignalError(signal);
    throw error;
  }
  const socket = conn.socket;
  let sent = 0;
  let lastProgress = 0;
  const remaining = size - offset;
  const onAbort = (): void => {
    socket.destroy();
  };
  if (conn.signal.aborted) onAbort();
  else conn.signal.addEventListener("abort", onAbort, { once: true });
  socket.setTimeout(client.config.transferIdleTimeoutMs, () => {
    socket.destroy(new Error("Transfer idle timeout"));
  });

  try {
    if (remaining > 0) {
      const readStream = createReadStream(local.realPath, { start: offset, end: size - 1 });
      try {
        for await (const raw of readStream) {
          const chunk = typeof raw === "string" ? Buffer.from(raw) : raw;
          if (conn.signal.aborted) throw transferSignalError(conn.signal);
          if (sent + chunk.length > remaining) {
            throw new WiredError("LOCAL_FILE_CHANGED", "Local file grew or changed during upload");
          }
          await writeChunk(socket, chunk);
          sent += chunk.length;
          const now = performance.now();
          if (now - lastProgress >= 200) {
            lastProgress = now;
            progress({
              phase: "uploading",
              transferred: offset + sent,
              total: size,
              message: `Uploaded ${offset + sent}/${size} bytes`,
            });
          }
        }
      } finally {
        readStream.destroy();
      }
      if (sent !== remaining) {
        throw new WiredError(
          "LOCAL_FILE_CHANGED",
          `Local file ended after ${offset + sent} of ${size} bytes; server partial kept for resume`,
          { details: { expected: size, sent: offset + sent } },
        );
      }
    }
    if (conn.signal.aborted) throw transferSignalError(conn.signal);
    await waitForSocketClose(socket, Math.max(30000, client.config.transferIdleTimeoutMs), conn.signal);
  } catch (error) {
    if (conn.signal.aborted) throw transferSignalError(conn.signal);
    if (error instanceof WiredError) throw error;
    throw new WiredError("TRANSFER_FAILED", `Upload failed: ${toErrorMessage(error)}`, { cause: error });
  } finally {
    conn.signal.removeEventListener("abort", onAbort);
    socket.setTimeout(0);
    conn.dispose();
    if (!socket.destroyed) socket.destroy();
  }
  await client.waitForTransferEnd(ready.tag, signal);

  progress({ phase: "verifying", transferred: size, total: size, message: "Verifying uploaded file" });
  const remote = await client.stat(remotePath);
  if (remote.type !== 0 || remote.size !== size) {
    throw new WiredError(
      "UPLOAD_VERIFY_FAILED",
      `Server reports ${remote.typeName} of size ${remote.size} after upload; expected file of size ${size}`,
      { details: { remote: remote } },
    );
  }
  const checksumVerified = Boolean(remote.checksum) && remote.checksum === checksum.checksum;
  if (remote.checksum && !checksumVerified) {
    throw new WiredError(
      "CHECKSUM_MISMATCH",
      `Server checksum ${remote.checksum} does not match local checksum ${checksum.checksum}`,
      { details: { expected: checksum.checksum, actual: remote.checksum } },
    );
  }
  progress({ phase: "verifying", transferred: size, total: size, message: "Complete" });
  return {
    path: remotePath,
    local_path: local.realPath,
    size,
    checksum: checksum.checksum,
    checksum_verified: checksumVerified,
    resumed_from: offset,
    bytes_sent: sent,
    elapsed_ms: Math.round(performance.now() - started),
  };
}
