import { reportProblem } from "../core/problems.ts";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { ensureDir, getCheckpointsDir } from "../config/paths.ts";

export interface FileSnapshotRecord {
  filePath: string;
  existed: boolean;
  blobHash?: string;
  /** Permission bits to put back; absent in older manifests. */
  mode?: number;
  timestamp: string;
}

export interface CheckpointManifest {
  nodeId: string;
  files: FileSnapshotRecord[];
}

function canonical(path: string): string {
  try {
    return join(realpathSync(dirname(path)), basename(path));
  } catch {
    return path;
  }
}

export class CheckpointManager {
  private baseDir: string;
  private blobsDir: string;
  private manifestsDir: string;
  private modifiedFilesLedger = new Set<string>();

  constructor(sessionId: string) {
    this.baseDir = getCheckpointsDir(sessionId);
    this.blobsDir = join(this.baseDir, "blobs");
    this.manifestsDir = join(this.baseDir, "manifests");
    this.restoreLedger();
  }

  private restoreLedger(): void {
    if (!existsSync(this.manifestsDir)) return;
    for (const file of readdirSync(this.manifestsDir)) {
      try {
        const manifest = JSON.parse(readFileSync(join(this.manifestsDir, file), "utf8")) as CheckpointManifest;
        for (const rec of manifest.files) this.modifiedFilesLedger.add(rec.filePath);
      } catch (err) {
        reportProblem("checkpoints", `Checkpoint manifest ${file} is unreadable; /rewind may not restore its files`, err);
      }
    }
  }

  snapshotFile(nodeId: string, filePath: string): void {
    const exists = existsSync(filePath);
    this.record(nodeId, filePath, exists ? readFileSync(filePath) : null, exists ? statSync(filePath).mode & 0o7777 : undefined);
  }

  /** Record a known pre-edit state (bytes, or null when the file did not exist) for a file changed outside the edit tools. */
  recordPriorState(nodeId: string, filePath: string, bytes: Buffer | null, mode?: number): void {
    this.record(nodeId, filePath, bytes, mode);
  }

  private record(nodeId: string, filePath: string, bytes: Buffer | null, mode?: number): void {
    ensureDir(this.blobsDir);
    ensureDir(this.manifestsDir);

    const manifestPath = join(this.manifestsDir, `${nodeId}.json`);
    const manifest: CheckpointManifest = existsSync(manifestPath)
      ? (JSON.parse(readFileSync(manifestPath, "utf8")) as CheckpointManifest)
      : { nodeId, files: [] };

    // Only capture the first pre-edit state for this file in this turn/node
    if (!manifest.files.some((f) => f.filePath === filePath)) {
      const existed = bytes !== null;
      let blobHash: string | undefined;
      if (bytes) {
        blobHash = createHash("sha256").update(bytes).digest("hex");
        const blobPath = join(this.blobsDir, blobHash);
        if (!existsSync(blobPath)) {
          writeFileSync(blobPath, bytes);
        }
      }
      manifest.files.push({
        filePath,
        existed,
        blobHash,
        ...(mode !== undefined ? { mode } : {}),
        timestamp: new Date().toISOString(),
      });
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
    }

    this.modifiedFilesLedger.add(filePath);
  }

  getModifiedFiles(): string[] {
    return Array.from(this.modifiedFilesLedger);
  }

  /** The file as it was before this session first changed it; undefined when the session never did. */
  firstVersionOf(filePath: string): { bytes: Buffer | null } | undefined {
    if (!existsSync(this.manifestsDir)) return undefined;
    const wanted = canonical(filePath);
    let first: FileSnapshotRecord | undefined;
    for (const file of readdirSync(this.manifestsDir)) {
      try {
        const manifest = JSON.parse(readFileSync(join(this.manifestsDir, file), "utf8")) as CheckpointManifest;
        for (const rec of manifest.files) {
          if (canonical(rec.filePath) === wanted && (!first || rec.timestamp < first.timestamp)) first = rec;
        }
      } catch {
        // restoreLedger already reported unreadable manifests
      }
    }
    if (!first) return undefined;
    const blob = first.blobHash ? join(this.blobsDir, first.blobHash) : null;
    return { bytes: blob && existsSync(blob) ? readFileSync(blob) : null };
  }

  rewindNode(nodeId: string): { restored: string[]; deleted: string[] } {
    const manifestPath = join(this.manifestsDir, `${nodeId}.json`);
    if (!existsSync(manifestPath)) {
      return { restored: [], deleted: [] };
    }
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as CheckpointManifest;
    const restored: string[] = [];
    const deleted: string[] = [];

    for (const rec of manifest.files) {
      if (rec.existed && rec.blobHash) {
        const blobPath = join(this.blobsDir, rec.blobHash);
        if (existsSync(blobPath)) {
          mkdirSync(dirname(rec.filePath), { recursive: true });
          writeFileSync(rec.filePath, readFileSync(blobPath));
          if (rec.mode !== undefined) chmodSync(rec.filePath, rec.mode);
          restored.push(rec.filePath);
        }
      } else if (!rec.existed && existsSync(rec.filePath)) {
        unlinkSync(rec.filePath);
        deleted.push(rec.filePath);
      }
    }

    return { restored, deleted };
  }
}
