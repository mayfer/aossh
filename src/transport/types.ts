export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut?: boolean;
}

export interface ExecOptions {
  stdin?: string;
  cwd?: string;
  timeoutMs?: number;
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

export interface Transport {
  readonly kind: "ssh" | "local";
  readonly label: string;
  readonly baseDir: string;

  isConnected(): boolean;
  ensureConnected(): Promise<void>;
  onConnectionChange?(listener: (connected: boolean, detail?: string) => void): () => void;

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
  execScript(relScriptPath: string, options?: ExecOptions): Promise<ExecResult>;
  execCommand(command: string, options?: ExecOptions): Promise<ExecResult>;
  watchApp(
    appId: string,
    onChange: (change: AppWatchChange) => void,
    onError?: (error: Error) => void,
  ): WatchHandle;
  close(): Promise<void>;
}
