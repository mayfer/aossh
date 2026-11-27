export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut?: boolean;
  aborted?: boolean;
}

export interface ExecOptions {
  stdin?: string | Uint8Array;
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: Record<string, string>;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
}

export interface WatchHandle {
  close(): void;
}

export type AppWatchChangeKind =
  | "manifest"
  | "state"
  | "events"
  | "inbox"
  | "activity"
  | "presenter_inbox"
  | "presenter_chat"
  | "heartbeat";

export interface AppWatchChange {
  kind: AppWatchChangeKind;
}

export interface PathStat {
  exists: boolean;
  isDirectory: boolean;
  size: number;
}

export interface Transport {
  readonly kind: "ssh" | "local";
  readonly label: string;
  readonly baseDir: string;

  isConnected(): boolean;
  ensureConnected(): Promise<void>;
  onConnectionChange?(listener: (connected: boolean, detail?: string) => void): () => void;

  /** Resolve remote or local $HOME so workspace cwd defaults accurately on target host */
  resolveHomeDir(): Promise<string>;

  /* App-store scoped file ops (relative to ~/.aossh baseDir) */
  mkdirp(relPath: string): Promise<void>;
  readFile(relPath: string): Promise<string | null>;
  readTailLines(
    relPath: string,
    maxLines: number,
  ): Promise<{ lines: string[]; byteSize: number }>;
  readFromOffset(
    relPath: string,
    byteOffset: number,
  ): Promise<{ chunk: string; nextOffset: number }>;
  writeFileAtomic(relPath: string, content: string, mode?: number): Promise<void>;
  appendLine(relPath: string, line: string): Promise<void>;
  listDir(relPath: string): Promise<string[]>;

  /* Arbitrary workspace path ops (for Pi read/write/edit/ls/find tools over SSH or local) */
  readPathBuffer(absPath: string): Promise<Buffer>;
  writePathAtomic(absPath: string, content: string | Buffer): Promise<void>;
  pathAccess(absPath: string, mode?: "r" | "rw"): Promise<void>;
  pathStat(absPath: string): Promise<PathStat>;
  readPathDir(absPath: string): Promise<string[]>;
  mkdirpPath(absPath: string): Promise<void>;

  /* Execution & watching */
  execScript(relScriptPath: string, options?: ExecOptions): Promise<ExecResult>;
  execCommand(command: string, options?: ExecOptions): Promise<ExecResult>;
  watchApp(
    appId: string,
    onChange: (change: AppWatchChange) => void,
    onError?: (error: Error) => void,
  ): WatchHandle;
  close(): Promise<void>;
}
