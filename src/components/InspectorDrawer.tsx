import React, { useState } from 'react';
import {
  Check,
  Copy,
  Download,
  FileCode2,
  FolderOutput,
  LogIn,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import {
  REASONING_LEVEL_OPTIONS,
  type AgentInstance,
  type ApprovalRequest,
  type Artifact,
  type ProviderAdapterConfig,
  type ReasoningLevel,
  type Room,
  type UsageReport,
} from '../shared/types';

export type InspectorTab = 'artifacts' | 'participants' | 'approvals' | 'usage';

interface InspectorDrawerProps {
  room: Room;
  activeTab: InspectorTab;
  onTabChange: (tab: InspectorTab) => void;
  artifacts: Artifact[];
  approvals: ApprovalRequest[];
  adapters: ProviderAdapterConfig[];
  usageReport: UsageReport | null;
  onRefreshUsage: () => Promise<void>;
  onEditAgent: (agent: AgentInstance) => void;
  onAddAgent: () => void;
  onOpenAssignPlayers: () => void;
  onRemoveAgent: (agentId: string) => void;
  onQuickSwapAdapter: (agentId: string, adapterId: string) => void;
  onQuickSwapModel: (agentId: string, model: string) => void;
  onQuickSwapLevel: (agentId: string, level: ReasoningLevel) => void;
  onOpenVendorConnect: (adapterId?: string) => void;
  onProposeWorkspaceWrite: (artifact: Artifact, targetPath: string) => Promise<void>;
  onResolveApproval: (
    approvalId: string,
    decision: 'approved' | 'rejected' | 'revision_requested',
    note?: string,
    resumeQueue?: boolean
  ) => Promise<void>;
}

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

export function InspectorDrawer({
  room,
  activeTab,
  onTabChange,
  artifacts,
  approvals,
  adapters,
  usageReport,
  onRefreshUsage,
  onEditAgent,
  onAddAgent,
  onOpenAssignPlayers,
  onRemoveAgent,
  onQuickSwapAdapter,
  onQuickSwapModel,
  onQuickSwapLevel,
  onOpenVendorConnect,
  onProposeWorkspaceWrite,
  onResolveApproval,
}: InspectorDrawerProps) {
  const [selectedArtifactId, setSelectedArtifactId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [targetPathDraft, setTargetPathDraft] = useState<Record<string, string>>({});
  const [proposingId, setProposingId] = useState<string | null>(null);
  const [refreshingUsage, setRefreshingUsage] = useState(false);

  const roomArtifacts = artifacts.filter((a) => a.roomId === room.id);
  const roomApprovals = approvals.filter((a) => a.roomId === room.id);
  const pendingApprovalCount = roomApprovals.filter((a) => a.status === 'pending').length;

  const handleCopy = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId(null), 1500);
    } catch {
      // Ignore clipboard failure
    }
  };

  const handleDownload = (artifact: Artifact) => {
    const ext =
      artifact.language === 'typescript'
        ? 'ts'
        : artifact.language === 'javascript'
          ? 'js'
          : artifact.language === 'python'
            ? 'py'
            : artifact.language === 'json'
              ? 'json'
              : 'md';
    const slug = artifact.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const blob = new Blob([artifact.content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${slug || artifact.id}.${ext}`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <aside className="w-[360px] shrink-0 border-l border-slate-200 bg-slate-50 flex flex-col h-full overflow-hidden">
      {/* Segmented inspector tabs */}
      <div className="px-3 pt-3 pb-2 border-b border-slate-200 bg-slate-50">
        <div className="grid grid-cols-4 gap-1 p-1 bg-slate-200/60 rounded-lg">
          {(
            [
              { id: 'artifacts', label: 'Artifacts', count: roomArtifacts.length },
              { id: 'participants', label: 'Players', count: room.agents.length },
              { id: 'approvals', label: 'Gates', count: pendingApprovalCount },
              { id: 'usage', label: 'Usage', count: 0 },
            ] as const
          ).map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => onTabChange(tab.id)}
                className={`px-2 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer tabular-nums ${
                  active
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {tab.label}
                {tab.count > 0 ? ` ${tab.count}` : ''}
              </button>
            );
          })}
        </div>
      </div>

      {/* Tab Body */}
      <div className="flex-1 overflow-y-auto p-4 space-y-4">
        {activeTab === 'artifacts' && (
          <>
            {roomArtifacts.length === 0 ? (
              <div className="py-10 text-center space-y-2">
                <FileCode2 className="w-6 h-6 text-slate-400 mx-auto" />
                <p className="text-sm font-medium text-slate-700">No artifacts generated yet</p>
                <p className="text-xs text-slate-500 max-w-[240px] mx-auto">
                  Structured specs, decision briefs, and fenced code blocks produced in this room appear here for inspection and gated workspace export.
                </p>
              </div>
            ) : (
              roomArtifacts.map((artifact) => {
                const expanded = selectedArtifactId === artifact.id || roomArtifacts.length === 1;
                const draftPath =
                  targetPathDraft[artifact.id] ??
                  artifact.targetWorkspacePath ??
                  `generated/${artifact.title
                    .toLowerCase()
                    .replace(/[^a-z0-9]+/g, '-')
                    .slice(0, 32)}.${artifact.language === 'typescript' ? 'ts' : 'md'}`;
                return (
                  <div
                    key={artifact.id}
                    className="bg-white border border-slate-200 rounded-lg overflow-hidden"
                  >
                    <button
                      type="button"
                      onClick={() =>
                        setSelectedArtifactId((prev) => (prev === artifact.id ? null : artifact.id))
                      }
                      className="w-full text-left px-3.5 py-3 hover:bg-slate-50/70 transition-colors cursor-pointer"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <h4 className="font-display text-sm font-semibold text-slate-900 leading-snug">
                          {artifact.title}
                        </h4>
                        <span className="font-mono text-[11px] text-slate-500 tabular-nums shrink-0">
                          v{artifact.version}
                        </span>
                      </div>
                      <div className="mt-1 text-xs text-slate-500 flex items-center gap-1.5 flex-wrap">
                        <span>{artifact.authorName}</span>
                        <span aria-hidden="true">·</span>
                        <span>{artifact.language}</span>
                        <span aria-hidden="true">·</span>
                        <span className="tabular-nums">{formatTime(artifact.createdAt)}</span>
                      </div>
                    </button>

                    {expanded && (
                      <div className="border-t border-slate-200 px-3.5 py-3 space-y-3">
                        <pre className="max-h-56 overflow-auto p-2.5 bg-slate-50 border border-slate-200 rounded text-[12px] font-mono text-slate-800 leading-relaxed whitespace-pre-wrap">
                          {artifact.content}
                        </pre>

                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => void handleCopy(artifact.id, artifact.content)}
                            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 rounded-md hover:bg-slate-50 cursor-pointer"
                          >
                            {copiedId === artifact.id ? (
                              <Check className="w-3.5 h-3.5 text-emerald-600" />
                            ) : (
                              <Copy className="w-3.5 h-3.5" />
                            )}
                            <span>{copiedId === artifact.id ? 'Copied' : 'Copy'}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDownload(artifact)}
                            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 rounded-md hover:bg-slate-50 cursor-pointer"
                          >
                            <Download className="w-3.5 h-3.5" />
                            <span>Export</span>
                          </button>
                        </div>

                        <div className="pt-2 border-t border-slate-100 space-y-1.5">
                          <label className="block text-[11px] font-medium text-slate-600">
                            Propose write to sandbox workspace (approval gated)
                          </label>
                          <div className="flex items-center gap-1.5">
                            <input
                              type="text"
                              value={draftPath}
                              onChange={(e) =>
                                setTargetPathDraft((prev) => ({
                                  ...prev,
                                  [artifact.id]: e.target.value,
                                }))
                              }
                              className="flex-1 min-w-0 px-2 py-1 text-xs font-mono border border-slate-200 rounded focus:outline-none focus:border-blue-600"
                            />
                            <button
                              type="button"
                              disabled={proposingId === artifact.id}
                              onClick={async () => {
                                setProposingId(artifact.id);
                                try {
                                  await onProposeWorkspaceWrite(artifact, draftPath);
                                  onTabChange('approvals');
                                } finally {
                                  setProposingId(null);
                                }
                              }}
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded cursor-pointer whitespace-nowrap"
                            >
                              <FolderOutput className="w-3.5 h-3.5" />
                              <span>{proposingId === artifact.id ? 'Queuing...' : 'Propose'}</span>
                            </button>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </>
        )}

        {activeTab === 'participants' && (
          <>
            <div className="flex items-center justify-between gap-2">
              <div className="text-xs text-slate-500">
                Assign players from your roster or hot-swap any seat’s provider and model.
              </div>
              <button
                type="button"
                onClick={onOpenAssignPlayers}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Assign Player</span>
              </button>
            </div>

            <div className="space-y-3">
              {room.agents.map((agent) => {
                const currentAdapter = adapters.find((a) => a.id === agent.adapterId);
                const modelOptions = Array.from(
                  new Set([...(currentAdapter?.availableModels ?? []), agent.model].filter(Boolean))
                );
                const roleDisplay =
                  agent.seniority &&
                  !agent.role.toLowerCase().includes(agent.seniority.toLowerCase())
                    ? `${agent.seniority} ${agent.role}`
                    : agent.role;

                return (
                  <div
                    key={agent.id}
                    className="bg-white border border-slate-200 rounded-lg p-3.5 space-y-2.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="font-display text-sm font-semibold text-slate-900">
                            {agent.name}
                          </span>
                          {agent.isSupervisor && (
                            <span className="text-[11px] font-medium text-blue-700">
                              · Lead
                            </span>
                          )}
                        </div>
                        <div className="text-xs text-slate-500 mt-0.5">{roleDisplay}</div>
                      </div>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => onEditAgent(agent)}
                          className="p-1.5 text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded transition-colors cursor-pointer"
                          title="Configure seat"
                        >
                          <Pencil className="w-3.5 h-3.5" />
                        </button>
                        {room.agents.length > 1 && (
                          <button
                            type="button"
                            onClick={() => onRemoveAgent(agent.id)}
                            className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-slate-100 rounded transition-colors cursor-pointer"
                            title="Remove from chat"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="space-y-2">
                      <div>
                        <div className="flex items-center justify-between mb-1">
                          <label className="text-[11px] text-slate-500">Provider / Runtime</label>
                          {agent.adapterId !== 'adapter_manual_relay' && (
                            <button
                              type="button"
                              onClick={() => onOpenVendorConnect(agent.adapterId)}
                              className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-600 hover:text-blue-700 cursor-pointer"
                            >
                              <LogIn className="w-3 h-3" />
                              <span>Connect</span>
                            </button>
                          )}
                        </div>
                        <select
                          value={agent.adapterId}
                          onChange={(e) => onQuickSwapAdapter(agent.id, e.target.value)}
                          className="w-full px-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-md focus:outline-none focus:border-blue-600"
                        >
                          {adapters.map((ad) => (
                            <option key={ad.id} value={ad.id}>
                              {ad.name}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label className="block text-[11px] text-slate-500 mb-1">Model</label>
                        <select
                          value={agent.model}
                          onChange={(e) => onQuickSwapModel(agent.id, e.target.value)}
                          className="w-full px-2.5 py-1.5 text-xs font-mono bg-slate-50 border border-slate-200 rounded-md focus:outline-none focus:border-blue-600"
                        >
                          {modelOptions.map((m) => (
                            <option key={m} value={m}>
                              {m}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label className="block text-[11px] text-slate-500 mb-1">
                          Model Level / Effort
                        </label>
                        <select
                          value={agent.reasoningLevel ?? 'auto'}
                          onChange={(e) =>
                            onQuickSwapLevel(agent.id, e.target.value as ReasoningLevel)
                          }
                          className="w-full px-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-md focus:outline-none focus:border-blue-600"
                        >
                          {REASONING_LEVEL_OPTIONS.filter(
                            (opt) =>
                              !currentAdapter?.supportedLevels ||
                              currentAdapter.supportedLevels.includes(opt.id)
                          ).map((opt) => (
                            <option key={opt.id} value={opt.id}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>

                    <div className="text-[11px] text-slate-500 flex items-center gap-1.5 flex-wrap pt-1 border-t border-slate-100">
                      <span>{agent.permissions.canReadWorkspace ? 'Workspace Read' : 'No FS Read'}</span>
                      <span aria-hidden="true">·</span>
                      <span>
                        {agent.permissions.canProposeEdits ? 'Propose Edits (Gated)' : 'Advisory Only'}
                      </span>
                    </div>
                  </div>
                );
              })}

              <button
                type="button"
                onClick={onAddAgent}
                className="w-full py-2 text-xs font-medium text-slate-600 hover:text-slate-900 border border-dashed border-slate-300 hover:border-slate-400 rounded-lg transition-colors cursor-pointer"
              >
                + Add Custom One-Off Seat
              </button>
            </div>
          </>
        )}

        {activeTab === 'approvals' && (
          <>
            {roomApprovals.length === 0 ? (
              <div className="py-10 text-center space-y-2">
                <ShieldCheck className="w-6 h-6 text-slate-400 mx-auto" />
                <p className="text-sm font-medium text-slate-700">No approval gates yet</p>
                <p className="text-xs text-slate-500 max-w-[240px] mx-auto">
                  Human-in-the-loop checkpoints and proposed workspace writes pause here for explicit sign-off.
                </p>
              </div>
            ) : (
              roomApprovals.map((apr) => {
                const statusClass =
                  apr.status === 'approved'
                    ? 'text-emerald-700'
                    : apr.status === 'pending'
                      ? 'text-amber-700'
                      : 'text-red-700';
                const statusLabel =
                  apr.status === 'approved'
                    ? 'Approved'
                    : apr.status === 'pending'
                      ? 'Pending Review'
                      : apr.status === 'revision_requested'
                        ? 'Revision Requested'
                        : 'Rejected';

                return (
                  <div
                    key={apr.id}
                    className="bg-white border border-slate-200 rounded-lg p-3.5 space-y-2.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <h4 className="text-sm font-semibold text-slate-900 leading-snug">
                        {apr.title}
                      </h4>
                      <span className={`text-[11px] font-semibold whitespace-nowrap ${statusClass}`}>
                        {statusLabel}
                      </span>
                    </div>
                    <p className="text-xs text-slate-600 leading-relaxed">{apr.summary}</p>
                    <div className="text-[11px] text-slate-500 flex items-center gap-1.5">
                      <span>{apr.requestingAgentName}</span>
                      <span aria-hidden="true">·</span>
                      <span className="tabular-nums">{formatTime(apr.createdAt)}</span>
                    </div>

                    {apr.status === 'pending' && (
                      <div className="flex items-center gap-1.5 pt-2 border-t border-slate-100">
                        <button
                          type="button"
                          onClick={() => void onResolveApproval(apr.id, 'approved', undefined, true)}
                          className="flex-1 px-2.5 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-md cursor-pointer whitespace-nowrap"
                        >
                          Approve
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            void onResolveApproval(apr.id, 'revision_requested', 'Needs adjustments')
                          }
                          className="px-2.5 py-1.5 text-xs font-medium text-amber-800 bg-amber-50 hover:bg-amber-100 border border-amber-200 rounded-md cursor-pointer whitespace-nowrap"
                        >
                          Revise
                        </button>
                        <button
                          type="button"
                          onClick={() => void onResolveApproval(apr.id, 'rejected')}
                          className="px-2.5 py-1.5 text-xs font-medium text-red-700 bg-red-50 hover:bg-red-100 border border-red-200 rounded-md cursor-pointer whitespace-nowrap"
                        >
                          Reject
                        </button>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </>
        )}

        {activeTab === 'usage' && (
          <div className="space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div className="text-xs text-slate-500">
                Room token usage &amp; live provider quota remaining.
              </div>
              <button
                type="button"
                disabled={refreshingUsage}
                onClick={async () => {
                  setRefreshingUsage(true);
                  try {
                    await onRefreshUsage();
                  } finally {
                    setRefreshingUsage(false);
                  }
                }}
                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 bg-white hover:bg-slate-100 border border-slate-200 rounded-md cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`w-3 h-3 ${refreshingUsage ? 'animate-spin' : ''}`} />
                <span>Refresh</span>
              </button>
            </div>

            {/* Room Players Token Usage */}
            <div className="space-y-2">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                Players in This Chat
              </div>
              {(usageReport?.roomAgents ?? []).length === 0 ? (
                <p className="text-xs text-slate-500 py-2">No players seated in this chat.</p>
              ) : (
                (usageReport?.roomAgents ?? []).map((ag) => {
                  const total = ag.inputTokens + ag.outputTokens;
                  return (
                    <div
                      key={ag.agentId}
                      className="bg-white border border-slate-200 rounded-lg p-3 space-y-1.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-display text-xs font-semibold text-slate-900 truncate">
                          {ag.agentName}
                        </span>
                        <span className="font-mono text-[11px] text-slate-600 tabular-nums shrink-0">
                          {total.toLocaleString()} tok · {ag.turns} turn{ag.turns === 1 ? '' : 's'}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-500 flex items-center justify-between gap-2">
                        <span className="font-mono truncate">
                          {ag.model}
                          {ag.reasoningLevel !== 'auto' ? ` · ${ag.reasoningLevel}` : ''}
                        </span>
                        <span className="font-mono tabular-nums shrink-0">
                          in {ag.inputTokens.toLocaleString()} / out {ag.outputTokens.toLocaleString()}
                        </span>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {/* Provider Quota & Rate Limits (Onboarded providers used in this chat) */}
            <div className="space-y-2 pt-2 border-t border-slate-200">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                Onboarded Providers in This Chat
              </div>
              {(usageReport?.adapters ?? []).length === 0 ? (
                <p className="text-xs text-slate-500 py-2">
                  No onboarded external or local CLI providers are seated in this chat yet.
                </p>
              ) : (
                (usageReport?.adapters ?? []).map((ad) => (
                <div
                  key={ad.adapterId}
                  className="bg-white border border-slate-200 rounded-lg p-3 space-y-2"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="font-display text-xs font-semibold text-slate-900">
                        {ad.adapterName}
                      </div>
                      <div className="text-[11px] text-slate-500">
                        {ad.planLabel ? `${ad.planLabel} · ` : ''}
                        Session: {(ad.sessionInputTokens + ad.sessionOutputTokens).toLocaleString()} tok ({ad.sessionTurns} turns)
                      </div>
                    </div>
                    <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 whitespace-nowrap">
                      {ad.source === 'live_cli'
                        ? 'Live CLI'
                        : ad.source === 'local_telemetry'
                          ? 'Local Quota'
                          : ad.source === 'http_headers'
                            ? 'Live Headers'
                            : 'Session'}
                    </span>
                  </div>

                  {ad.windows.length > 0 && (
                    <div className="space-y-2 pt-1">
                      {ad.windows.map((win, idx) => {
                        const rem = win.remainingPercent;
                        const barTone =
                          rem === undefined
                            ? 'bg-slate-400'
                            : rem >= 40
                              ? 'bg-emerald-500'
                              : rem >= 15
                                ? 'bg-amber-500'
                                : 'bg-red-500';
                        return (
                          <div key={idx} className="space-y-1">
                            <div className="flex items-center justify-between text-[11px] gap-2">
                              <span className="text-slate-700 font-medium truncate">
                                {win.label}
                              </span>
                              <span className="font-mono font-semibold text-slate-800 tabular-nums shrink-0">
                                {rem !== undefined ? `${rem}% left` : win.detail}
                              </span>
                            </div>
                            {rem !== undefined && (
                              <div className="h-1.5 w-full bg-slate-100 rounded-full overflow-hidden">
                                <div
                                  className={`h-full rounded-full ${barTone}`}
                                  style={{ width: `${Math.max(2, Math.min(100, rem))}%` }}
                                />
                              </div>
                            )}
                            {(win.detail || win.resetsAt) && (
                              <div className="text-[10px] text-slate-400 flex items-center justify-between gap-2">
                                <span className="truncate">{win.detail || ''}</span>
                                {win.resetsAt && (
                                  <span className="shrink-0 tabular-nums">
                                    Resets {new Date(win.resetsAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                                  </span>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {ad.note && (
                    <p className="text-[11px] text-slate-500 leading-snug">{ad.note}</p>
                  )}
                </div>
              ))
              )}
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}
