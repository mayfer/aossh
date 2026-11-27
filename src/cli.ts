#!/usr/bin/env bun
import path from "node:path";
import type { ThinkingLevel } from "@mariozechner/pi-agent-core";
import { BridgeServer, type AgentAttachment } from "./bridge/server.ts";
import { AppStore } from "./core/app-store.ts";
import { OpDispatcher } from "./core/op-dispatcher.ts";
import { DemoAgentRunner } from "./harness/demo-runner.ts";
import { DualAgentMetaHarness } from "./harness/meta-harness.ts";
import { hasAnyPiAuth, resolvePiRuntime } from "./harness/pi-models.ts";
import { AosshMcpServer } from "./mcp/server.ts";
import type { CoordinationMode } from "./shared/schema.ts";
import { LocalTransport } from "./transport/local.ts";
import { SshTransport } from "./transport/ssh.ts";
import type { Transport } from "./transport/types.ts";

interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
}

function parseCliArgs(argv: string[]): ParsedArgs {
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq >= 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }

  const knownCommands = new Set([
    "serve",
    "demo",
    "run",
    "mcp",
    "new",
    "op",
    "inspect",
    "help",
  ]);
  let command = "serve";
  if (positionals.length > 0 && knownCommands.has(positionals[0]!)) {
    command = positionals.shift()!;
  }
  return { command, positionals, flags };
}

function strFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const v = flags[key];
  return typeof v === "string" ? v : undefined;
}

function boolFlag(flags: Record<string, string | boolean>, key: string): boolean {
  return flags[key] === true || flags[key] === "true";
}

function createTransport(flags: Record<string, string | boolean>): Transport {
  const host = strFlag(flags, "host");
  const root = strFlag(flags, "root");
  if (host && !boolFlag(flags, "local")) {
    const portStr = strFlag(flags, "ssh-port");
    return new SshTransport({
      host,
      user: strFlag(flags, "user"),
      port: portStr ? Number.parseInt(portStr, 10) : undefined,
      identityFile: strFlag(flags, "identity"),
      remoteBaseDir: root,
    });
  }
  return new LocalTransport({
    baseDir: root ? path.resolve(root) : undefined,
  });
}

async function detectTailscaleInfo(): Promise<{ ip?: string; dnsName?: string }> {
  let ip: string | undefined;
  let dnsName: string | undefined;
  try {
    const p1 = Bun.spawn(["tailscale", "ip", "-4"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const out1 = await new Response(p1.stdout).text();
    if ((await p1.exited) === 0) {
      ip = out1.trim().split("\n")[0]?.trim() || undefined;
    }
  } catch {
    // ignore
  }
  try {
    const p2 = Bun.spawn(["tailscale", "status", "--json"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const out2 = await new Response(p2.stdout).text();
    if ((await p2.exited) === 0) {
      const parsed = JSON.parse(out2) as { Self?: { DNSName?: string } };
      dnsName = parsed.Self?.DNSName?.replace(/\.$/, "") || undefined;
    }
  } catch {
    // ignore
  }
  return { ip, dnsName };
}

function printHelp(): void {
  console.log(`aossh — Open-ended Agent GUI over SSH (Worker + Presenter)

Usage:
  aossh serve [options]         Start GUI bridge (+ optional live Worker/Presenter agents)
  aossh demo [options]          Start zero-API-key interactive demo (Rev 0 -> Rev 1 -> Rev 2)
  aossh run --app <id> [opts]   Run headless Worker + Presenter agents attached to an app
  aossh mcp --app <id> [opts]   Run stdio MCP server exposing Presenter ops to any external Worker
  aossh new <title> [opts]      Create a new app at revision 0 (+ optional --prompt)
  aossh op --app <id> <op> [json]  Call a Presenter op via the staleness-proof dispatcher
  aossh inspect --app <id>      Print manifest, active revision contract, and state keys

Transport options (work with every subcommand):
  --host <ssh-host>             Connect over multiplexed OpenSSH ControlMaster (zero remote install!)
  --user <ssh-user>             Optional SSH username
  --ssh-port <port>             Optional SSH port
  --identity <key-path>         Optional SSH identity file
  --local                       Use local filesystem (~/.aossh) instead of SSH (default if no --host)
  --root <dir>                  Override base directory (default ~/.aossh)

Bridge & Network options:
  --port <port>                 HTTP/WS bridge port (default 4177)
  --bind <ip> / --listen <ip>   Bind address (default 127.0.0.1; non-loopback requires session token)
  --tailscale                   Auto-bind to this host's Tailscale IPv4 and print MagicDNS URL
  --dev                         Allow Vite dev server origin (http://127.0.0.1:5173)

Agent & Pi Meta-Harness options:
  --app <id>                    App ID to preselect or create
  --cwd <dir>                   Workspace directory on target machine (defaults to remote $HOME)
  --mode <async|sync>           Coordination mode: parallel async or barrier sync (default async)
  --agents                      Attach live Pi-powered Worker + Presenter (also auto-enabled when auth exists)
  --no-agents                   Run bridge only without attaching built-in Pi agents
  --demo                        Attach zero-API-key interactive demo Worker + Presenter
  --provider <name>             Provider name (openrouter, anthropic, openai, google, or any Pi provider)
  --model <model>               Model for both agents (or --worker-model / --presenter-model)
  --thinking <level>            Pi thinking level: off|minimal|low|medium|high|xhigh (default medium)
  --base-url <url>              API base URL override (OpenRouter, LM Studio, Ollama, etc.)
  --api-key-file <path>         Read provider API key from a file (or set OPENROUTER_API_KEY_FILE / use ~/.pi/agent/auth.json)
  --prompt <text>               Seed an initial prompt immediately on startup
`);
}

function buildPiHarnessAttachment(
  store: AppStore,
  flags: Record<string, string | boolean>,
  defaultCwd: string,
): AgentAttachment {
  const provider = strFlag(flags, "provider");
  const baseUrl = strFlag(flags, "base-url");
  const apiKeyFile = strFlag(flags, "api-key-file");
  const sharedModel = strFlag(flags, "model");
  const thinkingLevel = strFlag(flags, "thinking") as ThinkingLevel | undefined;

  const workerRuntime = resolvePiRuntime("worker", {
    provider,
    model: strFlag(flags, "worker-model") ?? sharedModel,
    baseUrl,
    apiKeyFile,
    thinkingLevel,
  });
  const presenterRuntime = resolvePiRuntime("presenter", {
    provider,
    model: strFlag(flags, "presenter-model") ?? sharedModel,
    baseUrl,
    apiKeyFile,
    thinkingLevel,
  });

  if (!workerRuntime || !presenterRuntime) {
    throw new Error(
      "No Pi provider auth detected. Log into Pi (~/.pi/agent/auth.json), set OPENROUTER_API_KEY / ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY (or *_FILE / --api-key-file), or run with --demo.",
    );
  }

  const harnesses = new Map<string, DualAgentMetaHarness>();
  const label = `pi · W:${workerRuntime.label} / P:${presenterRuntime.label}`;

  return {
    label,
    async ensureApp(appId, workspaceCwd) {
      if (harnesses.has(appId)) return;
      const harness = new DualAgentMetaHarness({
        store,
        appId,
        workerRuntime,
        presenterRuntime,
        workspaceCwd: workspaceCwd ?? defaultCwd,
      });
      harnesses.set(appId, harness);
      await harness.start();
    },
    async triggerPresenterSync(appId) {
      const h = harnesses.get(appId);
      if (!h) return null;
      return h.triggerPresenterSync("User clicked Sync UI");
    },
    async notifyInbox(appId) {
      const h = harnesses.get(appId);
      if (h) await h.notifyInbox();
    },
    async notifyPresenterInbox(appId) {
      const h = harnesses.get(appId);
      if (h) await h.notifyPresenterInbox();
    },
    async abortAgent(appId, target) {
      const h = harnesses.get(appId);
      if (!h) return;
      if (target === "worker") await h.abortWorker();
      else await h.abortPresenter();
    },
    stopAll() {
      for (const h of harnesses.values()) h.stop();
      harnesses.clear();
    },
  };
}

function buildDemoAttachment(store: AppStore): AgentAttachment {
  const runners = new Map<string, DemoAgentRunner>();
  return {
    label: "Demo Worker + Presenter (offline)",
    async ensureApp(appId, workspaceCwd) {
      if (runners.has(appId)) return;
      const runner = new DemoAgentRunner({ store, appId, workspaceCwd });
      runners.set(appId, runner);
      await runner.start();
    },
    async triggerPresenterSync(appId) {
      const runner = runners.get(appId);
      if (!runner) return null;
      return runner.triggerPresenterSync();
    },
    async notifyInbox(appId) {
      const runner = runners.get(appId);
      if (runner) await runner.notifyInbox();
    },
    async notifyPresenterInbox(appId) {
      const runner = runners.get(appId);
      if (runner) await runner.notifyPresenterInbox();
    },
    async abortAgent(appId, target) {
      const runner = runners.get(appId);
      if (!runner) return;
      if (target === "worker") await runner.abortWorker();
      else await runner.abortPresenter();
    },
    stopAll() {
      for (const r of runners.values()) r.stop();
      runners.clear();
    },
  };
}

async function main(): Promise<void> {
  const { command, positionals, flags } = parseCliArgs(process.argv.slice(2));
  if (command === "help" || boolFlag(flags, "help")) {
    printHelp();
    return;
  }

  const transport = createTransport(flags);
  const store = new AppStore(transport);
  const mode = (strFlag(flags, "mode") === "sync" ? "sync" : "async") as CoordinationMode;
  const cwd = strFlag(flags, "cwd") ?? (transport.kind === "local" ? process.cwd() : undefined);

  if (command === "new") {
    await transport.ensureConnected();
    const title = positionals.join(" ").trim() || "New Agent Task";
    const manifest = await store.createApp({
      appId: strFlag(flags, "app"),
      title,
      mode,
      workspaceCwd: cwd,
    });
    const prompt = strFlag(flags, "prompt");
    if (prompt) {
      await store.appendEvent(manifest.appId, {
        type: "user_prompt",
        text: prompt,
        source: "chat",
      });
      await store.appendInbox(manifest.appId, {
        kind: "prompt",
        revision: 0,
        text: prompt,
      });
    }
    console.log(JSON.stringify(manifest, null, 2));
    await transport.close();
    return;
  }

  if (command === "inspect") {
    await transport.ensureConnected();
    const appId = strFlag(flags, "app") ?? positionals[0];
    if (!appId) {
      const apps = await store.listApps();
      console.log(JSON.stringify({ target: transport.label, apps }, null, 2));
    } else {
      const { snapshot } = await store.getSnapshot(appId, 40);
      console.log(JSON.stringify(snapshot, null, 2));
    }
    await transport.close();
    return;
  }

  if (command === "op") {
    await transport.ensureConnected();
    const appId = strFlag(flags, "app");
    const opName = positionals[0];
    if (!appId || !opName) {
      console.error("Usage: aossh op --app <app-id> <op-name> [json-args] [--rev <n>]");
      process.exit(1);
    }
    const rawArgs = positionals[1] ? JSON.parse(positionals[1]) : {};
    const revStr = strFlag(flags, "rev");
    const dispatcher = new OpDispatcher(store);
    const result = await dispatcher.call(appId, {
      op: opName,
      args: rawArgs,
      expectedRevision: revStr ? Number.parseInt(revStr, 10) : undefined,
    });
    console.log(JSON.stringify(result, null, 2));
    await transport.close();
    process.exit(result.ok ? 0 : 2);
  }

  if (command === "mcp") {
    const appId = strFlag(flags, "app") ?? positionals[0];
    if (!appId) {
      console.error("Usage: aossh mcp --app <app-id> [--host <ssh-host> | --local]");
      process.exit(1);
    }
    const server = new AosshMcpServer({ store, appId });
    await server.start();
    await transport.close();
    return;
  }

  if (command === "run") {
    await transport.ensureConnected();
    const resolvedCwd = cwd ?? (await transport.resolveHomeDir());
    const appId = strFlag(flags, "app") ?? positionals[0] ?? "default";
    let manifest = await store.readManifest(appId);
    if (!manifest) {
      manifest = await store.createApp({
        appId,
        title: strFlag(flags, "title") ?? appId,
        mode,
        workspaceCwd: resolvedCwd,
      });
    }
    const isDemo = boolFlag(flags, "demo");
    const attachment = isDemo
      ? buildDemoAttachment(store)
      : buildPiHarnessAttachment(store, flags, resolvedCwd);

    const initialPrompt = strFlag(flags, "prompt");
    if (initialPrompt) {
      await store.appendEvent(appId, {
        type: "user_prompt",
        text: initialPrompt,
        source: "chat",
      });
      await store.appendInbox(appId, {
        kind: "prompt",
        revision: manifest.revision,
        text: initialPrompt,
      });
    }

    await attachment.ensureApp(appId, manifest.workspaceCwd ?? resolvedCwd);
    console.error(
      `[aossh] Agent runner active on app="${appId}" (${transport.label}) mode=${manifest.mode} provider=${attachment.label}`,
    );

    await new Promise<void>((resolve) => {
      const shutdown = () => {
        attachment.stopAll?.();
        void transport.close().finally(resolve);
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
    });
    return;
  }

  // `serve` or `demo`
  await transport.ensureConnected();
  const resolvedCwd = cwd ?? (await transport.resolveHomeDir());

  const isDemo = command === "demo" || boolFlag(flags, "demo");
  const wantAgents =
    boolFlag(flags, "agents") ||
    Boolean(strFlag(flags, "provider")) ||
    Boolean(strFlag(flags, "model")) ||
    Boolean(strFlag(flags, "worker-model")) ||
    Boolean(strFlag(flags, "presenter-model")) ||
    Boolean(strFlag(flags, "thinking")) ||
    Boolean(strFlag(flags, "api-key-file"));

  let agentAttachment: AgentAttachment | undefined;
  if (isDemo) {
    agentAttachment = buildDemoAttachment(store);
  } else if (wantAgents) {
    agentAttachment = buildPiHarnessAttachment(store, flags, resolvedCwd);
  } else {
    const noAgents = boolFlag(flags, "no-agents");
    if (!noAgents && hasAnyPiAuth()) {
      agentAttachment = buildPiHarnessAttachment(store, flags, resolvedCwd);
    }
  }

  let defaultAppId = strFlag(flags, "app");
  if (!defaultAppId && isDemo) {
    defaultAppId = "demo-cockpit";
  }

  if (defaultAppId) {
    const existing = await store.readManifest(defaultAppId);
    if (!existing) {
      await store.createApp({
        appId: defaultAppId,
        title: isDemo ? "Demo Agent Cockpit" : defaultAppId,
        mode,
        workspaceCwd: resolvedCwd,
      });
    } else if (strFlag(flags, "mode") && existing.mode !== mode) {
      await store.updateMode(defaultAppId, mode);
    }

    const initialPrompt = strFlag(flags, "prompt");
    if (initialPrompt) {
      const m = await store.readManifest(defaultAppId);
      await store.appendEvent(defaultAppId, {
        type: "user_prompt",
        text: initialPrompt,
        source: "chat",
      });
      await store.appendInbox(defaultAppId, {
        kind: "prompt",
        revision: m?.revision ?? 0,
        text: initialPrompt,
      });
    }

    if (agentAttachment) {
      const m = await store.readManifest(defaultAppId);
      await agentAttachment.ensureApp(defaultAppId, m?.workspaceCwd ?? resolvedCwd);
    }
  }

  let bindHost = strFlag(flags, "bind") ?? strFlag(flags, "listen") ?? "127.0.0.1";
  const allowedHosts: string[] = [];
  let tailscaleDns: string | undefined;

  if (boolFlag(flags, "tailscale")) {
    const ts = await detectTailscaleInfo();
    if (!ts.ip) {
      throw new Error(
        "Could not detect Tailscale IPv4 (`tailscale ip -4` failed). Pass --bind <ip> explicitly or ensure tailscaled is running.",
      );
    }
    bindHost = ts.ip;
    allowedHosts.push(ts.ip);
    if (ts.dnsName) {
      tailscaleDns = ts.dnsName;
      allowedHosts.push(ts.dnsName);
    }
  }

  const portStr = strFlag(flags, "port");
  const bridge = new BridgeServer({
    transport,
    hostname: bindHost,
    allowedHosts,
    port: portStr ? Number.parseInt(portStr, 10) : 4177,
    devCorsOrigin: boolFlag(flags, "dev") ? "http://127.0.0.1:5173" : undefined,
    defaultAppId,
    defaultWorkspaceCwd: resolvedCwd,
    agentAttachment,
  });

  const info = await bridge.start();

  console.log("");
  console.log(`  aossh bridge ready!`);
  console.log(`  ─────────────────────────────────────────────────────`);
  console.log(`  GUI URL:      ${info.url}`);
  if (tailscaleDns) {
    console.log(`  Tailscale:    http://${tailscaleDns}:${info.port}/?token=${info.token}`);
  }
  console.log(`  Target:       ${transport.label}`);
  console.log(`  Agents:       ${agentAttachment ? agentAttachment.label : "External / Bring-Your-Own-Agent (MCP or CLI)"}`);
  if (defaultAppId) {
    console.log(`  Active app:   ${defaultAppId} (mode: ${mode})`);
  }
  console.log(`  ─────────────────────────────────────────────────────`);
  console.log(`  Press Ctrl+C to disconnect cleanly.`);
  console.log("");

  await new Promise<void>((resolve) => {
    const shutdown = () => {
      console.log("\n[aossh] Shutting down bridge and SSH transport...");
      void bridge.stop().finally(resolve);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  });
}

main().catch((err) => {
  console.error(`[aossh] Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
