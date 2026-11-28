import * as fs from "node:fs";
import * as path from "node:path";
import { emptyState, StoredState } from "./types";

/**
 * Demo stand-in for Postgres (DESIGN §4). The brief requires the demo to
 * run with Node.js alone, so the "database" is one JSON file on disk.
 * What carries over from the design is the part the rules depend on:
 * every mutation is committed to disk before the caller is told it
 * succeeded, and a brand-new process/engine reading the same file sees
 * exactly what the previous one committed (the restart check in demo.ts
 * relies on this). Atomicity is approximated by write-temp-then-rename.
 */
export class FileStore {
  constructor(private readonly filePath: string) {}

  load(): StoredState {
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      return JSON.parse(raw) as StoredState;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return emptyState();
      throw err;
    }
  }

  save(state: StoredState): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
    fs.renameSync(tmp, this.filePath); // atomic-ish commit point
  }

  clear(): void {
    try {
      fs.unlinkSync(this.filePath);
    } catch {
      /* already gone */
    }
  }
}
