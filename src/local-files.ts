import { lstat, mkdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { WiredError } from "@wired/client";

export interface DownloadTarget {
  finalPath: string;
  partPath: string;
  relativePath: string;
}

export class LocalSandbox {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  private async ensureRootReal(): Promise<string> {
    await mkdir(this.root, { recursive: true });
    return realpath(this.root);
  }

  private inside(rootReal: string, candidate: string): boolean {
    const rel = path.relative(rootReal, candidate);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  }

  /** Resolve the nearest existing ancestor and append the missing suffix, without creating anything. */
  private async canonicalizeCandidate(candidate: string): Promise<string> {
    const suffix: string[] = [];
    let current = candidate;
    for (;;) {
      try {
        const real = await realpath(current);
        return path.join(real, ...suffix.reverse());
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
        const parent = path.dirname(current);
        if (parent === current) return candidate;
        suffix.push(path.basename(current));
        current = parent;
      }
    }
  }

  /** Resolve an existing regular file inside the sandbox (symlinks allowed only if they stay inside). */
  async existingFile(input: string): Promise<{ realPath: string; relativePath: string; size: number }> {
    if (!input || input.includes("\0")) throw new WiredError("LOCAL_PATH", "Local path is empty or invalid");
    const rootReal = await this.ensureRootReal();
    const lexical = path.isAbsolute(input) ? path.resolve(input) : path.resolve(rootReal, input);
    let real: string;
    try {
      real = await realpath(lexical);
    } catch {
      throw new WiredError("LOCAL_PATH", `Local file not found: ${input}`);
    }
    if (!this.inside(rootReal, real)) {
      throw new WiredError("LOCAL_PATH", `Local path resolves outside configured root: ${input}`);
    }
    const st = await stat(real);
    if (!st.isFile()) throw new WiredError("LOCAL_PATH", `Local path is not a regular file: ${input}`);
    return { realPath: real, relativePath: path.relative(rootReal, real), size: st.size };
  }

  /** Resolve/allocate a download destination inside the sandbox. Creates parent directories within the root. */
  async downloadTarget(input: string, overwrite: boolean): Promise<DownloadTarget> {
    if (!input || input.includes("\0")) throw new WiredError("LOCAL_PATH", "Local destination is empty or invalid");
    const rootReal = await this.ensureRootReal();
    const lexical = path.isAbsolute(input) ? path.resolve(input) : path.resolve(rootReal, input);
    const base = path.basename(lexical);
    if (!base || base === "." || base === "..") {
      throw new WiredError("LOCAL_PATH", `Invalid local destination: ${input}`);
    }
    let parentReal: string;
    try {
      parentReal = await this.canonicalizeCandidate(path.dirname(lexical));
    } catch (error) {
      throw new WiredError("LOCAL_PATH", `Cannot resolve local destination: ${input}`, { cause: error });
    }
    if (!this.inside(rootReal, parentReal)) {
      throw new WiredError("LOCAL_PATH", `Local destination escapes configured root: ${input}`);
    }
    await mkdir(parentReal, { recursive: true });
    const finalPath = path.join(parentReal, base);
    const partPath = `${finalPath}.part`;

    try {
      const st = await lstat(finalPath);
      if (st.isDirectory()) throw new WiredError("LOCAL_PATH", `Local destination is a directory: ${input}`);
      if (!overwrite) {
        throw new WiredError("LOCAL_PATH", `Local destination already exists (set overwrite=true to replace): ${input}`);
      }
    } catch (error) {
      if (error instanceof WiredError) throw error;
    }

    try {
      const partStat = await lstat(partPath);
      if (!partStat.isFile() || partStat.isSymbolicLink()) {
        throw new WiredError("LOCAL_PATH", `Partial download path is not a regular file: ${path.basename(partPath)}`);
      }
    } catch (error) {
      if (error instanceof WiredError) throw error;
    }

    return { finalPath, partPath, relativePath: path.relative(rootReal, finalPath) };
  }
}
