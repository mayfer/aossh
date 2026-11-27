import type { Contract, PresenterOp } from "../shared/schema.ts";
import { validateArgsAgainstSchema } from "../shared/bindings.ts";
import { assertSafeId, assertSafeScriptName } from "../shared/validation.ts";
import type { AppStore } from "./app-store.ts";

export interface OpCallInput {
  op: string;
  args?: unknown;
  expectedRevision?: number;
}

export type OpDispatchResult =
  | {
      ok: true;
      op: string;
      resolvedOp: string;
      activeRevision: number;
      revisionChanged: boolean;
      result: unknown;
      contractSummary?: string;
      availableOps?: Array<{ name: string; description: string }>;
    }
  | {
      ok: false;
      reason: "no_revision_yet" | "contract_updated" | "invalid_args" | "execution_failed";
      activeRevision: number;
      fallbackRecorded: boolean;
      error: string;
      contract?: Contract;
    };

/**
 * Staleness-proof Worker -> Presenter op dispatcher.
 *
 * Key guarantees:
 * 1. Late-bound: reads manifest.json on every invocation; never holds a stale path.
 * 2. Alias-compatible: transparently routes old op names when Rev N+1 provides an alias.
 * 3. Zero data loss on breaking UI revisions: if Rev N+1 removed/changed an op,
 *    records `op_fallback` into work/events.jsonl (so Presenter reconciles it) and
 *    returns the full fresh contract.json inline to the Worker.
 */
export class OpDispatcher {
  constructor(private readonly store: AppStore) {}

  async getCurrentContract(appId: string): Promise<{
    activeRevision: number;
    mode: "async" | "sync";
    contract: Contract | null;
    stateKeys: string[];
  }> {
    const manifest = await this.store.readManifest(appId);
    if (!manifest) throw new Error(`App "${appId}" not found`);
    const state = await this.store.readState(appId);
    const stateKeys = Object.keys(state);
    if (manifest.revision === 0) {
      return { activeRevision: 0, mode: manifest.mode, contract: null, stateKeys };
    }
    const rev = await this.store.readRevision(appId, manifest.revision);
    if ("error" in rev) {
      return { activeRevision: manifest.revision, mode: manifest.mode, contract: null, stateKeys };
    }
    return {
      activeRevision: manifest.revision,
      mode: manifest.mode,
      contract: rev.contract,
      stateKeys,
    };
  }

  async call(appId: string, input: OpCallInput): Promise<OpDispatchResult> {
    assertSafeId(input.op, "op");
    const manifest = await this.store.readManifest(appId);
    if (!manifest) {
      throw new Error(`App "${appId}" not found`);
    }

    const activeRev = manifest.revision;
    if (activeRev === 0) {
      await this.store.appendEvent(appId, {
        type: "op_fallback",
        op: input.op,
        fromRevision: input.expectedRevision,
        activeRevision: 0,
        args: input.args ?? {},
        reason: "No Presenter revision published yet (revision 0)",
      });
      return {
        ok: false,
        reason: "no_revision_yet",
        activeRevision: 0,
        fallbackRecorded: true,
        error:
          "Presenter has not published revision 1 yet. Your update was safely logged to work/events.jsonl.",
      };
    }

    const rev = await this.store.readRevision(appId, activeRev);
    if ("error" in rev) {
      await this.store.appendEvent(appId, {
        type: "op_fallback",
        op: input.op,
        fromRevision: input.expectedRevision,
        activeRevision: activeRev,
        args: input.args ?? {},
        reason: rev.error,
      });
      return {
        ok: false,
        reason: "execution_failed",
        activeRevision: activeRev,
        fallbackRecorded: true,
        error: rev.error,
      };
    }

    const contract = rev.contract;
    const opDef = findOp(contract, input.op);

    if (!opDef) {
      const reason =
        input.expectedRevision !== undefined && input.expectedRevision !== activeRev
          ? `Op "${input.op}" from revision ${input.expectedRevision} no longer exists in revision ${activeRev}`
          : `Op "${input.op}" is not declared in revision ${activeRev}`;

      await this.store.appendEvent(appId, {
        type: "op_fallback",
        op: input.op,
        fromRevision: input.expectedRevision,
        activeRevision: activeRev,
        args: input.args ?? {},
        reason,
      });

      return {
        ok: false,
        reason: "contract_updated",
        activeRevision: activeRev,
        fallbackRecorded: true,
        error: `${reason}. Payload was preserved in work/events.jsonl; use the updated contract below.`,
        contract,
      };
    }

    const argValidation = validateArgsAgainstSchema(input.args ?? {}, opDef.argsSchema);
    if (!argValidation.ok) {
      const revChanged =
        input.expectedRevision !== undefined && input.expectedRevision !== activeRev;
      if (revChanged) {
        await this.store.appendEvent(appId, {
          type: "op_fallback",
          op: input.op,
          fromRevision: input.expectedRevision,
          activeRevision: activeRev,
          args: input.args ?? {},
          reason: `Schema changed in revision ${activeRev}: ${argValidation.error}`,
        });
        return {
          ok: false,
          reason: "contract_updated",
          activeRevision: activeRev,
          fallbackRecorded: true,
          error: `Op "${input.op}" signature changed in revision ${activeRev}: ${argValidation.error}. Payload preserved in work/events.jsonl.`,
          contract,
        };
      }
      return {
        ok: false,
        reason: "invalid_args",
        activeRevision: activeRev,
        fallbackRecorded: false,
        error: argValidation.error,
        contract,
      };
    }

    try {
      let result: unknown;
      if (opDef.kind === "state") {
        result = await this.store.mutateState(
          appId,
          {
            stateKey: opDef.stateKey,
            mutation: opDef.mutation,
            path: opDef.path,
            idField: opDef.idField,
            maxItems: opDef.maxItems,
          },
          input.args ?? {},
        );
      } else {
        assertSafeScriptName(opDef.script);
        const scriptRel = `${this.store.revDir(appId, activeRev)}/ops/${opDef.script}`;
        const execRes = await this.store.transport.execScript(scriptRel, {
          stdin: JSON.stringify(input.args ?? {}),
          cwd: manifest.workspaceCwd,
          timeoutMs: opDef.timeoutMs ?? 15_000,
          env: {
            AOSSH_APP_ID: appId,
            AOSSH_REVISION: String(activeRev),
            AOSSH_OP: opDef.name,
            AOSSH_BASE_DIR: this.store.transport.baseDir,
            AOSSH_APP_DIR: `${this.store.transport.baseDir}/apps/${appId}`,
            AOSSH_STATE_DIR: `${this.store.transport.baseDir}/apps/${appId}/state`,
          },
        });
        if (execRes.exitCode !== 0) {
          throw new Error(
            execRes.stderr.trim() || `Op script "${opDef.script}" exited with ${execRes.exitCode}`,
          );
        }
        const trimmed = execRes.stdout.trim();
        try {
          result = trimmed ? JSON.parse(trimmed) : { ok: true };
        } catch {
          result = { output: trimmed };
        }
      }

      await this.store.appendEvent(appId, {
        type: "op_call",
        op: opDef.name,
        revision: activeRev,
        args: input.args ?? {},
        ok: true,
        summary:
          opDef.name !== input.op
            ? `Invoked "${opDef.name}" (via alias "${input.op}") on rev ${activeRev}`
            : `Invoked "${opDef.name}" on rev ${activeRev}`,
      });

      const revisionChanged =
        input.expectedRevision !== undefined && input.expectedRevision !== activeRev;

      return {
        ok: true,
        op: input.op,
        resolvedOp: opDef.name,
        activeRevision: activeRev,
        revisionChanged,
        result,
        ...(revisionChanged
          ? {
              contractSummary: contract.summary,
              availableOps: contract.ops.map((o) => ({
                name: o.name,
                description: o.description,
              })),
            }
          : {}),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.store.appendEvent(appId, {
        type: "op_call",
        op: opDef.name,
        revision: activeRev,
        args: input.args ?? {},
        ok: false,
        summary: msg,
      });
      return {
        ok: false,
        reason: "execution_failed",
        activeRevision: activeRev,
        fallbackRecorded: false,
        error: msg,
        contract,
      };
    }
  }
}

function findOp(contract: Contract, name: string): PresenterOp | undefined {
  return contract.ops.find(
    (op) => op.name === name || (op.aliases && op.aliases.includes(name)),
  );
}
