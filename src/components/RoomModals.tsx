import React, { useEffect, useRef, useState } from 'react';
import { Check, Plus, Search, UserPlus, X } from 'lucide-react';
import {
  BUILT_IN_ROLES,
  COLLABORATION_MODES,
  REASONING_LEVEL_OPTIONS,
  SENIORITY_LEVELS,
  type AgentInstance,
  type CollaborationMode,
  type PlayerProfile,
  type ProviderAdapterConfig,
  type ReasoningLevel,
  type WorkflowDefinition,
  type WorkspaceFileEntry,
} from '../shared/types';

function formatRoleLabel(role: string, seniority?: string): string {
  if (!seniority) return role;
  return role.toLowerCase().includes(seniority.toLowerCase()) ? role : `${seniority} ${role}`;
}

export function playerToAgentInstance(player: PlayerProfile): Partial<AgentInstance> {
  return {
    playerId: player.id,
    name: player.name,
    role: player.role,
    seniority: player.seniority,
    tags: player.tags ?? [],
    customInstructions: player.description,
    adapterId: player.adapterId,
    model: player.model,
    reasoningLevel: player.reasoningLevel ?? 'auto',
    permissions: { ...player.permissions },
    isSupervisor: Boolean(player.isSupervisor),
    individualContext: '',
  };
}

interface NewRoomModalProps {
  isOpen: boolean;
  players: PlayerProfile[];
  preselectedPlayerIds?: string[];
  adapters: ProviderAdapterConfig[];
  workflows: WorkflowDefinition[];
  workspaceFiles: WorkspaceFileEntry[];
  onClose: () => void;
  onGoToPlayers: () => void;
  onCreate: (payload: {
    title: string;
    description: string;
    mode: CollaborationMode;
    sharedContext: string;
    attachedWorkspaceFiles: string[];
    customWorkflowId?: string;
    agents: Partial<AgentInstance>[];
  }) => Promise<void>;
}

export function NewRoomModal({
  isOpen,
  players,
  preselectedPlayerIds,
  adapters,
  workflows,
  workspaceFiles,
  onClose,
  onGoToPlayers,
  onCreate,
}: NewRoomModalProps) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [mode, setMode] = useState<CollaborationMode>('manual_conductor');
  const [customWorkflowId, setCustomWorkflowId] = useState<string>(workflows[0]?.id ?? '');
  const [sharedContext, setSharedContext] = useState('');
  const [selectedFiles, setSelectedFiles] = useState<string[]>([]);
  const [selectedPlayerIds, setSelectedPlayerIds] = useState<string[]>([]);
  const [playerSearch, setPlayerSearch] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (!isOpen) {
      wasOpenRef.current = false;
      return;
    }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;
    if (preselectedPlayerIds && preselectedPlayerIds.length > 0) {
      setSelectedPlayerIds(preselectedPlayerIds);
    } else if (players.length >= 2) {
      setSelectedPlayerIds([players[0].id, players[1].id]);
    } else if (players.length === 1) {
      setSelectedPlayerIds([players[0].id]);
    } else {
      setSelectedPlayerIds([]);
    }
    setError(null);
  }, [isOpen, preselectedPlayerIds, players]);

  useEffect(() => {
    if (!isOpen) return;
    const validIds = new Set(players.map((player) => player.id));
    setSelectedPlayerIds((current) => {
      const next = current.filter((id) => validIds.has(id));
      return next.length === current.length ? current : next;
    });
  }, [isOpen, players]);

  if (!isOpen) return null;

  const togglePlayer = (playerId: string) => {
    setSelectedPlayerIds((prev) =>
      prev.includes(playerId) ? prev.filter((id) => id !== playerId) : [...prev, playerId]
    );
  };

  const applyTemplate = (preset: 'pair' | 'roundtable' | 'gated') => {
    if (preset === 'pair') {
      setTitle('Senior & Junior Pair Review');
      setDescription('Junior player drafts the first version and Senior player reviews and refines.');
      setMode('manual_conductor');
      const senior = players.find((p) => (p.seniority ?? '').toLowerCase() === 'senior');
      const junior = players.find((p) => (p.seniority ?? '').toLowerCase() === 'junior');
      const pairIds = [senior?.id, junior?.id].filter((id): id is string => Boolean(id));
      if (pairIds.length > 0) setSelectedPlayerIds(pairIds);
    } else if (preset === 'roundtable') {
      setTitle('Cross-Functional Strategy Roundtable');
      setDescription('Multiple perspectives evaluate goals, trade-offs, and risks together.');
      setMode('roundtable');
      const ids = players.slice(0, 3).map((p) => p.id);
      if (ids.length > 0) setSelectedPlayerIds(ids);
    } else {
      setTitle('Reviewed & Gated Deliverable');
      setDescription('Structured drafting and critical review with an explicit human approval checkpoint.');
      setMode('human_in_the_loop');
      const ids = players.slice(0, 3).map((p) => p.id);
      if (ids.length > 0) setSelectedPlayerIds(ids);
    }
  };

  const filteredPlayers = players.filter((p) => {
    const q = playerSearch.trim().toLowerCase().replace(/^#+/, '');
    if (!q) return true;
    return (
      p.name.toLowerCase().includes(q) ||
      (p.tags ?? []).some((t) => t.toLowerCase().includes(q)) ||
      p.role.toLowerCase().includes(q) ||
      (p.seniority ?? '').toLowerCase().includes(q) ||
      p.model.toLowerCase().includes(q)
    );
  });

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) {
      setError('Please enter a chat name.');
      return;
    }
    const chosenPlayers = selectedPlayerIds
      .map((id) => players.find((p) => p.id === id))
      .filter((p): p is PlayerProfile => Boolean(p));

    if (chosenPlayers.length === 0) {
      setError('Assign at least one Player to this chat.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await onCreate({
        title: title.trim(),
        description: description.trim(),
        mode,
        sharedContext: sharedContext.trim(),
        attachedWorkspaceFiles: selectedFiles,
        customWorkflowId: mode === 'custom' ? customWorkflowId : undefined,
        agents: chosenPlayers.map((p) => playerToAgentInstance(p)),
      });
      setTitle('');
      setDescription('');
      setSharedContext('');
      setSelectedFiles([]);
      setPlayerSearch('');
      onClose();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Unable to create chat.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/35 p-4">
      <div className="w-full max-w-2xl max-h-[90vh] flex flex-col bg-white border border-slate-200 rounded-xl shadow-xl overflow-hidden">
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200">
          <div>
            <h2 className="font-display text-lg font-semibold text-slate-900">
              Start New Chat
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Step 2: Pick Players from your roster and choose how you want to direct the conversation.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 text-slate-500 hover:text-slate-900 rounded-lg hover:bg-slate-100 transition-colors cursor-pointer"
            aria-label="Close modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex-1 overflow-y-auto px-6 py-5 space-y-5">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="text-xs font-medium text-slate-600">Quick setups:</span>
            <div className="flex items-center gap-1.5 flex-wrap">
              <button
                type="button"
                onClick={() => applyTemplate('pair')}
                className="px-2.5 py-1 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md transition-colors cursor-pointer whitespace-nowrap"
              >
                Senior + Junior Pair
              </button>
              <button
                type="button"
                onClick={() => applyTemplate('roundtable')}
                className="px-2.5 py-1 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md transition-colors cursor-pointer whitespace-nowrap"
              >
                Strategy Roundtable
              </button>
              <button
                type="button"
                onClick={() => applyTemplate('gated')}
                className="px-2.5 py-1 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md transition-colors cursor-pointer whitespace-nowrap"
              >
                Reviewed & Gated Deliverable
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1.5">Chat Name</label>
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g., Q3 Launch Campaign Review, Vendor Contract Audit"
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1.5">
                Conversation Flow Mode
              </label>
              <select
                value={mode}
                onChange={(e) => setMode(e.target.value as CollaborationMode)}
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
              >
                {COLLABORATION_MODES.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label} ({m.orchestrationType})
                  </option>
                ))}
              </select>
            </div>
          </div>

          {mode === 'custom' && workflows.length > 0 && (
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1.5">
                Custom Workflow Pipeline
              </label>
              <select
                value={customWorkflowId}
                onChange={(e) => setCustomWorkflowId(e.target.value)}
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white focus:outline-none focus:border-blue-600"
              >
                {workflows.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name} ({w.steps.length} steps)
                  </option>
                ))}
              </select>
            </div>
          )}

          {/* Assign Players Picker */}
          <div className="pt-2 border-t border-slate-200 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">
                  Assign Players ({selectedPlayerIds.length} selected)
                </h3>
                <p className="text-xs text-slate-500">
                  Click any players from your roster to seat them in this chat. Order determines speaking order in Sequential mode.
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onGoToPlayers();
                }}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-blue-700 hover:bg-blue-50 rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <UserPlus className="w-3.5 h-3.5" />
                <span>Create Player</span>
              </button>
            </div>

            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={playerSearch}
                onChange={(e) => setPlayerSearch(e.target.value)}
                placeholder="Search players by name or #tag..."
                className="w-full pl-8 pr-3 py-1.5 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 max-h-64 overflow-y-auto pr-0.5">
              {filteredPlayers.map((player) => {
                const orderIdx = selectedPlayerIds.indexOf(player.id);
                const selected = orderIdx !== -1;
                const ad = adapters.find((a) => a.id === player.adapterId);
                return (
                  <button
                    key={player.id}
                    type="button"
                    onClick={() => togglePlayer(player.id)}
                    className={`text-left p-3 rounded-lg border transition-colors cursor-pointer ${
                      selected
                        ? 'border-blue-600 bg-blue-50/50'
                        : 'border-slate-200 bg-white hover:border-slate-300'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="font-display text-xs font-semibold text-slate-900 truncate">
                          {player.name}
                        </div>
                        <div className="text-[11px] font-medium text-slate-600 mt-0.5 truncate">
                          {formatRoleLabel(player.role, player.seniority)}
                        </div>
                      </div>
                      <span
                        className={`w-5 h-5 rounded-md flex items-center justify-center text-[11px] font-mono shrink-0 ${
                          selected
                            ? 'bg-blue-600 text-white'
                            : 'border border-slate-300 text-transparent'
                        }`}
                      >
                        {selected ? orderIdx + 1 : <Check className="w-3 h-3" />}
                      </span>
                    </div>
                    {player.tags && player.tags.length > 0 && (
                      <div className="mt-1.5 text-[11px] font-mono text-slate-500 truncate">
                        {player.tags.map((t) => `#${t}`).join('  ')}
                      </div>
                    )}
                    <div className="mt-1.5 text-[11px] font-mono text-slate-400 truncate">
                      {ad?.name ?? 'Adapter'} · {player.model}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1.5">
              Shared Chat Brief (Optional)
            </label>
            <textarea
              value={sharedContext}
              onChange={(e) => setSharedContext(e.target.value)}
              rows={2}
              placeholder="Goals, constraints, tone, or decision criteria shared with all assigned players..."
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600 resize-none"
            />
          </div>

          {workspaceFiles.length > 0 && (
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1.5">
                Attach Workspace Files
              </label>
              <div className="flex flex-wrap gap-1.5">
                {workspaceFiles.map((f) => {
                  const checked = selectedFiles.includes(f.path);
                  return (
                    <button
                      key={f.path}
                      type="button"
                      onClick={() =>
                        setSelectedFiles((prev) =>
                          checked ? prev.filter((p) => p !== f.path) : [...prev, f.path]
                        )
                      }
                      className={`px-2.5 py-1 text-xs font-mono rounded-md border transition-colors cursor-pointer ${
                        checked
                          ? 'bg-blue-50 border-blue-600 text-blue-700'
                          : 'bg-white border-slate-200 text-slate-600 hover:border-slate-300'
                      }`}
                    >
                      {f.path}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {error && <p className="text-xs font-medium text-red-600">{error}</p>}
        </form>

        <div className="flex items-center justify-end gap-2.5 px-6 py-3.5 border-t border-slate-200 bg-slate-50">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 text-sm font-medium text-slate-700 hover:text-slate-900 rounded-lg hover:bg-slate-200/60 transition-colors cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={submitting || selectedPlayerIds.length === 0}
            onClick={(e) => void handleSubmit(e as unknown as React.FormEvent)}
            className="px-4 py-2 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
          >
            {submitting ? 'Starting...' : `Start Chat (${selectedPlayerIds.length} Players)`}
          </button>
        </div>
      </div>
    </div>
  );
}

interface AssignPlayersModalProps {
  isOpen: boolean;
  roomTitle: string;
  seatedAgents: AgentInstance[];
  players: PlayerProfile[];
  adapters: ProviderAdapterConfig[];
  onClose: () => void;
  onAssignPlayer: (player: PlayerProfile) => Promise<void>;
  onCreateCustomSeat: () => void;
  onGoToPlayers: () => void;
}

export function AssignPlayersModal({
  isOpen,
  roomTitle,
  seatedAgents,
  players,
  adapters,
  onClose,
  onAssignPlayer,
  onCreateCustomSeat,
  onGoToPlayers,
}: AssignPlayersModalProps) {
  const [search, setSearch] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [assignError, setAssignError] = useState<string | null>(null);

  if (!isOpen) return null;

  const filtered = players.filter((p) => {
    const q = search.trim().toLowerCase().replace(/^#+/, '');
    if (!q) return true;
    return (
      p.name.toLowerCase().includes(q) ||
      (p.tags ?? []).some((t) => t.toLowerCase().includes(q)) ||
      p.role.toLowerCase().includes(q) ||
      (p.seniority ?? '').toLowerCase().includes(q) ||
      p.model.toLowerCase().includes(q)
    );
  });

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/35 p-4">
      <div className="w-full max-w-lg max-h-[85vh] flex flex-col bg-white border border-slate-200 rounded-xl shadow-xl overflow-hidden">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200">
          <div>
            <h2 className="font-display text-base font-semibold text-slate-900">
              Assign Players to Chat
            </h2>
            <p className="text-xs text-slate-500 mt-0.5 truncate max-w-sm">{roomTitle}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 text-slate-500 hover:text-slate-900 rounded-md hover:bg-slate-100 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 border-b border-slate-200 space-y-2.5 bg-slate-50/70">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search players by name or #tag..."
              className="w-full pl-8 pr-3 py-1.5 text-xs bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
            />
          </div>
        </div>

        <div className="flex-1 overflow-y-auto divide-y divide-slate-100">
          {filtered.map((player) => {
            const seatCount = seatedAgents.filter((a) => a.playerId === player.id).length;
            const ad = adapters.find((a) => a.id === player.adapterId);
            return (
              <div
                key={player.id}
                className="px-5 py-3.5 flex items-center justify-between gap-3 hover:bg-slate-50/70"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="font-display text-sm font-semibold text-slate-900 truncate">
                      {player.name}
                    </span>
                    <span className="text-xs text-slate-500 truncate">
                      · {formatRoleLabel(player.role, player.seniority)}
                    </span>
                  </div>
                  {player.tags && player.tags.length > 0 && (
                    <div className="text-[11px] font-mono text-slate-500 mt-0.5 truncate">
                      {player.tags.map((t) => `#${t}`).join('  ')}
                    </div>
                  )}
                  <div className="text-[11px] font-mono text-slate-400 mt-0.5 truncate">
                    {ad?.name ?? 'Adapter'} · {player.model}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={busyId === player.id}
                  onClick={async () => {
                    setBusyId(player.id);
                    setAssignError(null);
                    try {
                      await onAssignPlayer(player);
                    } catch (err: unknown) {
                      setAssignError(err instanceof Error ? err.message : 'Unable to assign player.');
                    } finally {
                      setBusyId(null);
                    }
                  }}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                    seatCount > 0
                      ? 'text-slate-700 bg-slate-100 hover:bg-slate-200'
                      : 'text-white bg-blue-600 hover:bg-blue-700'
                  }`}
                >
                  {busyId === player.id
                    ? 'Adding...'
                    : seatCount > 0
                      ? `Seated (${seatCount}) · Add Again`
                      : 'Assign'}
                </button>
              </div>
            );
          })}
        </div>

        {assignError && (
          <div className="px-5 py-2 text-xs text-red-700 bg-red-50 border-t border-red-200">
            {assignError}
          </div>
        )}

        <div className="px-5 py-3 border-t border-slate-200 bg-slate-50 flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => {
              onClose();
              onGoToPlayers();
            }}
            className="text-xs font-medium text-blue-600 hover:text-blue-700 cursor-pointer"
          >
            Manage Players Roster
          </button>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                onClose();
                onCreateCustomSeat();
              }}
              className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-300 bg-white hover:bg-slate-50 rounded-md cursor-pointer whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>One-off Seat</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-md cursor-pointer"
            >
              Done
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

interface AgentEditorModalProps {
  isOpen: boolean;
  initialAgent: AgentInstance | null;
  adapters: ProviderAdapterConfig[];
  customRoles: string[];
  onAddCustomRole: (role: string) => Promise<void>;
  onClose: () => void;
  onSave: (agent: AgentInstance) => Promise<void>;
}

export function AgentEditorModal({
  isOpen,
  initialAgent,
  adapters,
  customRoles,
  onAddCustomRole,
  onClose,
  onSave,
}: AgentEditorModalProps) {
  const defaultAdapter = adapters.find((a) => a.runtimeType === 'manual_relay') ?? adapters[0];
  const initialAdapter =
    adapters.find((a) => a.id === initialAgent?.adapterId) ?? defaultAdapter;
  const knownInitialModels = initialAdapter?.availableModels ?? [];
  const initialModelIsCustom = Boolean(
    initialAgent?.model &&
      knownInitialModels.length > 0 &&
      !knownInitialModels.includes(initialAgent.model)
  );

  const [name, setName] = useState(initialAgent?.name ?? '');
  const [role, setRole] = useState(initialAgent?.role ?? 'Specialist');
  const [seniority, setSeniority] = useState(initialAgent?.seniority ?? '');
  const [adapterId, setAdapterId] = useState(
    initialAgent?.adapterId ?? defaultAdapter?.id ?? 'adapter_manual_relay'
  );
  const [model, setModel] = useState(
    initialModelIsCustom
      ? '__custom__'
      : initialAgent?.model ?? defaultAdapter?.defaultModel ?? 'human-relay'
  );
  const [reasoningLevel, setReasoningLevel] = useState<ReasoningLevel>(
    initialAgent?.reasoningLevel ?? defaultAdapter?.defaultLevel ?? 'auto'
  );
  const [customModel, setCustomModel] = useState(
    initialModelIsCustom ? initialAgent?.model ?? '' : ''
  );
  const [customInstructions, setCustomInstructions] = useState(
    initialAgent?.customInstructions ?? ''
  );
  const [individualContext, setIndividualContext] = useState(
    initialAgent?.individualContext ?? ''
  );
  const [isSupervisor, setIsSupervisor] = useState(Boolean(initialAgent?.isSupervisor));
  const [permissions, setPermissions] = useState(
    initialAgent?.permissions ?? {
      canReadWorkspace: true,
      canProposeEdits: false,
      canRequestCommands: false,
      requiresApproval: true,
    }
  );
  const [saving, setSaving] = useState(false);

  if (!isOpen) return null;

  const selectedAdapter = adapters.find((a) => a.id === adapterId) ?? defaultAdapter;
  const allRoles = Array.from(new Set([...BUILT_IN_ROLES, ...customRoles, role].filter(Boolean)));
  const resolvedModel =
    model === '__custom__'
      ? customModel.trim() || selectedAdapter?.defaultModel || 'human-relay'
      : model;

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    const cleanRole = role.trim() || 'Specialist';
    setSaving(true);
    try {
      if (
        !BUILT_IN_ROLES.includes(cleanRole as (typeof BUILT_IN_ROLES)[number]) &&
        !customRoles.includes(cleanRole)
      ) {
        await onAddCustomRole(cleanRole).catch(() => undefined);
      }
      await onSave({
        id: initialAgent?.id || `ag_${Math.random().toString(36).slice(2, 9)}`,
        playerId: initialAgent?.playerId,
        name: name.trim(),
        role: cleanRole,
        seniority: seniority.trim() || undefined,
        tags: initialAgent?.tags ?? [],
        adapterId,
        model: resolvedModel,
        reasoningLevel,
        customInstructions: customInstructions.trim(),
        individualContext: individualContext.trim(),
        isSupervisor,
        permissions,
        sessionId: initialAgent?.sessionId || `sess_${Math.random().toString(36).slice(2, 9)}`,
      });
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/35 p-4">
      <div className="w-full max-w-lg max-h-[90vh] flex flex-col bg-white border border-slate-200 rounded-xl shadow-xl overflow-hidden">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200">
          <h2 className="font-display text-base font-semibold text-slate-900">
            {initialAgent ? `Configure ${initialAgent.name}` : 'Add Custom Seat to Chat'}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 text-slate-500 hover:text-slate-900 rounded-md hover:bg-slate-100 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSave} className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Player Name</label>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g., Clara"
                required
                className="w-full px-3 py-1.5 text-sm border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Role / Title</label>
              <input
                type="text"
                list="seat-role-suggestions"
                value={role}
                onChange={(e) => setRole(e.target.value)}
                placeholder="e.g., Marketing Lead, Tax Advisor"
                className="w-full px-3 py-1.5 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
              />
              <datalist id="seat-role-suggestions">
                {allRoles.map((r) => (
                  <option key={r} value={r} />
                ))}
              </datalist>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Level</label>
              <select
                value={seniority}
                onChange={(e) => setSeniority(e.target.value)}
                className="w-full px-3 py-1.5 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
              >
                <option value="">None</option>
                {SENIORITY_LEVELS.map((lvl) => (
                  <option key={lvl} value={lvl}>
                    {lvl}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Provider / Runtime
              </label>
              <select
                value={adapterId}
                onChange={(e) => {
                  const nextId = e.target.value;
                  setAdapterId(nextId);
                  const found = adapters.find((a) => a.id === nextId);
                  if (found) {
                    setModel(found.defaultModel);
                    setReasoningLevel(found.defaultLevel ?? 'auto');
                    setCustomModel('');
                  }
                }}
                className="w-full px-3 py-1.5 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
              >
                {adapters.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Model</label>
              <select
                value={model}
                onChange={(e) => setModel(e.target.value)}
                className="w-full px-3 py-1.5 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600 font-mono"
              >
                {(selectedAdapter?.availableModels ?? []).map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
                <option value="__custom__">Custom model ID...</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Model Level / Effort
              </label>
              <select
                value={reasoningLevel}
                onChange={(e) => setReasoningLevel(e.target.value as ReasoningLevel)}
                className="w-full px-3 py-1.5 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
              >
                {REASONING_LEVEL_OPTIONS.filter(
                  (opt) =>
                    !selectedAdapter?.supportedLevels ||
                    selectedAdapter.supportedLevels.includes(opt.id)
                ).map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {model === '__custom__' && (
            <input
              type="text"
              value={customModel}
              onChange={(e) => setCustomModel(e.target.value)}
              placeholder="Enter custom model ID (e.g., gpt-4.1, llama3.2)"
              className="w-full px-3 py-1.5 text-xs font-mono border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
            />
          )}

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Persona & Instructions
            </label>
            <textarea
              value={customInstructions}
              onChange={(e) => setCustomInstructions(e.target.value)}
              rows={2}
              placeholder="How this player should approach drafts, analysis, reviews, and disagreements..."
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600 resize-none"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Chat-Specific Notes
            </label>
            <textarea
              value={individualContext}
              onChange={(e) => setIndividualContext(e.target.value)}
              rows={2}
              placeholder="Private notes or focus just for this chat..."
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600 resize-none"
            />
          </div>

          <div className="pt-2 border-t border-slate-200 space-y-2">
            <div className="text-xs font-medium text-slate-700">Permissions & Seat Role</div>
            <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={permissions.canReadWorkspace}
                onChange={(e) =>
                  setPermissions((p) => ({ ...p, canReadWorkspace: e.target.checked }))
                }
                className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
              />
              <span>Read attached workspace files</span>
            </label>
            <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={permissions.canProposeEdits}
                onChange={(e) =>
                  setPermissions((p) => ({ ...p, canProposeEdits: e.target.checked }))
                }
                className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
              />
              <span>Propose workspace file edits (always human-gated)</span>
            </label>
            <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={isSupervisor}
                onChange={(e) => setIsSupervisor(e.target.checked)}
                className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
              />
              <span>Designate as Lead / Supervisor seat in this chat</span>
            </label>
          </div>
        </form>

        <div className="flex items-center justify-end gap-2 px-5 py-3 border-t border-slate-200 bg-slate-50">
          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-200/60 rounded-lg cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={saving || !name.trim()}
            onClick={(e) => void handleSave(e as unknown as React.FormEvent)}
            className="px-4 py-1.5 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg cursor-pointer"
          >
            {saving ? 'Saving...' : 'Save Seat'}
          </button>
        </div>
      </div>
    </div>
  );
}
