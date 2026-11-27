import React from "react";
import type { AppSnapshot } from "../../shared/schema.ts";

interface ContractDrawerProps {
  snapshot: AppSnapshot;
  onClose: () => void;
}

export function ContractDrawer({ snapshot, onClose }: ContractDrawerProps) {
  const { manifest, contract, state, activity } = snapshot;
  const wStats = activity?.worker.stats;
  const pStats = activity?.presenter.stats;

  const fmtTokens = (n?: number) => (n !== undefined ? n.toLocaleString() : "0");
  const fmtCost = (n?: number) => (n !== undefined ? `$${n.toFixed(4)}` : "$0.0000");

  return (
    <div className="bios-modal-backdrop" onClick={onClose}>
      <div className="bios-modal wide" onClick={(e) => e.stopPropagation()}>
        <div className="bios-modal-head">
          <div>
            <div className="bios-modal-title">
              Presenter Contract · Rev {manifest.revision}
            </div>
            <div className="bios-modal-sub">
              {manifest.mode.toUpperCase()} · {manifest.appId}
              {manifest.workspaceCwd ? ` · ${manifest.workspaceCwd}` : ""}
            </div>
          </div>
          <button className="bios-btn" onClick={onClose}>
            Close
          </button>
        </div>

        <div className="bios-modal-body">
          {(wStats || pStats) && (
            <div className="bios-box">
              <div className="bios-box-title">PI HARNESS TELEMETRY (TOKENS · COST · CONTEXT)</div>
              <div className="bios-stats-grid">
                <div className="bios-stat-card">
                  <div className="bios-stat-head">
                    <span>WORKER SESSION</span>
                    <span>{activity?.worker.status.toUpperCase()}</span>
                  </div>
                  <div className="bios-stat-row">
                    <span className="bios-txt-muted">Tokens</span>
                    <span>
                      {fmtTokens(wStats?.totalTokens)} ({fmtTokens(wStats?.inputTokens)} in /{" "}
                      {fmtTokens(wStats?.outputTokens)} out)
                    </span>
                  </div>
                  <div className="bios-stat-row">
                    <span className="bios-txt-muted">Cost / Context</span>
                    <span>
                      {fmtCost(wStats?.costUsd)}
                      {wStats?.contextPercent != null ? ` · ${wStats.contextPercent}% ctx` : ""}
                    </span>
                  </div>
                </div>

                <div className="bios-stat-card">
                  <div className="bios-stat-head cyan">
                    <span>PRESENTER SESSION</span>
                    <span>{activity?.presenter.status.toUpperCase()}</span>
                  </div>
                  <div className="bios-stat-row">
                    <span className="bios-txt-muted">Tokens</span>
                    <span>
                      {fmtTokens(pStats?.totalTokens)} ({fmtTokens(pStats?.inputTokens)} in /{" "}
                      {fmtTokens(pStats?.outputTokens)} out)
                    </span>
                  </div>
                  <div className="bios-stat-row">
                    <span className="bios-txt-muted">Cost / Context</span>
                    <span>
                      {fmtCost(pStats?.costUsd)}
                      {pStats?.contextPercent != null ? ` · ${pStats.contextPercent}% ctx` : ""}
                    </span>
                  </div>
                </div>
              </div>
            </div>
          )}

          {manifest.presenterNote && (
            <div className="bios-box">
              <div className="bios-box-title">PRESENTER NOTE</div>
              <div>{manifest.presenterNote}</div>
            </div>
          )}

          {!contract ? (
            <div className="bios-box">
              <div className="bios-box-title">NO CONTRACT YET</div>
              <div>Currently at Revision 0 (raw streaming mode).</div>
            </div>
          ) : (
            <>
              <div className="bios-box">
                <div className="bios-box-title">CONTRACT SUMMARY (VISIBLE TO WORKER)</div>
                <div>{contract.summary}</div>
              </div>

              <div className="bios-box">
                <div className="bios-box-title">
                  WORKER-CALLABLE OPS ({contract.ops.length}) // LATE-BOUND &amp; STALENESS-PROOF
                </div>
                {contract.ops.length === 0 ? (
                  <div className="bios-txt-muted">No ops exposed in this revision.</div>
                ) : (
                  <div className="bios-list">
                    {contract.ops.map((op) => (
                      <div key={op.name} className="bios-list-row">
                        <div className="bios-list-row-top">
                          <span className="bios-txt-yellow">{op.name}</span>
                          <span className="bios-tag">
                            {op.kind === "state"
                              ? `state/${op.stateKey} :: ${op.mutation}`
                              : `shell :: ${op.script}`}
                          </span>
                          {op.aliases && op.aliases.length > 0 && (
                            <span className="bios-tag cyan">
                              aliases: {op.aliases.join(", ")}
                            </span>
                          )}
                        </div>
                        <div className="bios-txt-muted">{op.description}</div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="bios-box">
                <div className="bios-box-title">GUI ACTIONS ({contract.actions.length})</div>
                {contract.actions.length === 0 ? (
                  <div className="bios-txt-muted">No interactive actions declared.</div>
                ) : (
                  <div className="bios-list">
                    {contract.actions.map((a) => (
                      <div key={a.name} className="bios-list-row">
                        <div className="bios-list-row-top">
                          <span className="bios-txt-green">{a.name}</span>
                          <span className="bios-tag">
                            {a.kind === "shell"
                              ? `shell :: ${a.script}`
                              : a.kind === "inbox"
                                ? `inbox :: ${a.inboxKind}`
                                : `state_patch :: ${a.stateKey}`}
                          </span>
                        </div>
                        {a.description && <div className="bios-txt-muted">{a.description}</div>}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}

          <div className="bios-box">
            <div className="bios-box-title">
              LIVE STATE SNAPSHOT ({Object.keys(state).length} KEYS)
            </div>
            <pre className="bios-pre">{JSON.stringify(state, null, 2)}</pre>
          </div>
        </div>
      </div>
    </div>
  );
}
