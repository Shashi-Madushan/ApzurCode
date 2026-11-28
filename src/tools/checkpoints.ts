import { reportProblem } from "../core/problems.ts";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ensureDir, getCheckpointsDir } from "../config/paths.ts";

export interface FileSnapshotRecord {
  filePath: string;
  existed: boolean;
  blobHash?: string;
  timestamp: string;
}

export interface CheckpointManifest {
  nodeId: string;
  files: FileSnapshotRecord[];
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
    this.record(nodeId, filePath, existsSync(filePath) ? readFileSync(filePath) : null);
  }

  /** Record a known pre-edit state (bytes, or null when the file did not exist) for a file changed outside the edit tools. */
  recordPriorState(nodeId: string, filePath: string, bytes: Buffer | null): void {
    this.record(nodeId, filePath, bytes);
  }

  private record(nodeId: string, filePath: string, bytes: Buffer | null): void {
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
        timestamp: new Date().toISOString(),
      });
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
    }

    this.modifiedFilesLedger.add(filePath);
  }

  getModifiedFiles(): string[] {
    return Array.from(this.modifiedFilesLedger);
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
