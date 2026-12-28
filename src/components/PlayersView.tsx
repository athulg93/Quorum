import React, { useMemo, useState } from 'react';
import {
  Copy,
  LogIn,
  MessageSquarePlus,
  Plus,
  Search,
  Trash2,
  UserPlus,
  X,
} from 'lucide-react';
import {
  BUILT_IN_ROLES,
  REASONING_LEVEL_OPTIONS,
  SENIORITY_LEVELS,
  type AgentPermissions,
  type PlayerProfile,
  type ProviderAdapterConfig,
  type ReasoningLevel,
  type Room,
} from '../shared/types';

interface PlayersViewProps {
  players: PlayerProfile[];
  rooms: Room[];
  adapters: ProviderAdapterConfig[];
  customRoles: string[];
  onCreatePlayer: (payload: {
    name: string;
    role: string;
    seniority?: string;
    tags?: string[];
    description: string;
    adapterId: string;
    model: string;
    reasoningLevel?: ReasoningLevel;
    permissions: AgentPermissions;
    isSupervisor: boolean;
  }) => Promise<PlayerProfile>;
  onUpdatePlayer: (
    playerId: string,
    patch: Partial<PlayerProfile> & { syncToRooms?: boolean }
  ) => Promise<void>;
  onDeletePlayer: (playerId: string) => Promise<void>;
  onAddCustomRole: (role: string) => Promise<void>;
  onAssignPlayerToRoom: (player: PlayerProfile, roomId: string) => Promise<void>;
  onStartChatWithPlayer: (player: PlayerProfile) => void;
  onOpenVendorConnect: (adapterId: string) => void;
}

interface PlayerDraft {
  name: string;
  role: string;
  seniority: string;
  tags: string[];
  description: string;
  adapterId: string;
  model: string;
  reasoningLevel: ReasoningLevel;
  customModel: string;
  permissions: AgentPermissions;
  isSupervisor: boolean;
}

const ARCHETYPE_PRESETS: Array<{
  label: string;
  name: string;
  role: string;
  seniority: string;
  tags: string[];
  description: string;
  canProposeEdits: boolean;
  isSupervisor: boolean;
}> = [
  {
    label: 'Senior Specialist',
    name: 'Alex Rivera',
    role: 'Senior Specialist',
    seniority: 'Senior',
    tags: ['senior', 'review'],
    description:
      '10+ years of domain experience. Reviews drafts carefully for accuracy, edge cases, and strategic alignment before signing off. Gives direct, constructive guidance to junior teammates.',
    canProposeEdits: true,
    isSupervisor: true,
  },
  {
    label: 'Junior Associate',
    name: 'Taylor Kim',
    role: 'Junior Associate',
    seniority: 'Junior',
    tags: ['junior', 'drafting'],
    description:
      'Fast-moving junior teammate. Produces clean first drafts quickly, explains reasoning transparently, asks clarifying questions when instructions are ambiguous, and iterates on senior feedback.',
    canProposeEdits: true,
    isSupervisor: false,
  },
  {
    label: 'Critical Reviewer',
    name: 'Noah Vance',
    role: 'Critical Reviewer',
    seniority: 'Principal',
    tags: ['critic', 'risk'],
    description:
      'Skeptical reviewer who stress-tests assumptions, catches hidden risks or compliance gaps, and pushes for concrete evidence before approval.',
    canProposeEdits: false,
    isSupervisor: false,
  },
  {
    label: 'Researcher / Analyst',
    name: 'Priya Nair',
    role: 'Research Analyst',
    seniority: 'Senior',
    tags: ['research', 'analysis'],
    description:
      'Gathers facts, compares competing options objectively, structures trade-off tables, and summarizes clear recommendations.',
    canProposeEdits: false,
    isSupervisor: false,
  },
];

function formatRoleWithSeniority(role: string, seniority?: string): string {
  if (!seniority) return role;
  return role.toLowerCase().includes(seniority.toLowerCase()) ? role : `${seniority} ${role}`;
}

function getInitials(name: string): string {
  return (
    name
      .trim()
      .split(/\s+/)
      .map((p) => p[0])
      .join('')
      .slice(0, 2)
      .toUpperCase() || 'PL'
  );
}

function adapterStatusSummary(adapter?: ProviderAdapterConfig): { text: string; tone: string } {
  if (!adapter) return { text: 'Unknown', tone: 'text-slate-500' };
  if (adapter.status === 'ready') return { text: 'Ready', tone: 'text-emerald-700' };
  if (adapter.status === 'relay_ready') return { text: 'Relay Ready', tone: 'text-blue-700' };
  return { text: 'Setup Required', tone: 'text-amber-700' };
}

export function PlayersView({
  players,
  rooms,
  adapters,
  customRoles,
  onCreatePlayer,
  onUpdatePlayer,
  onDeletePlayer,
  onAddCustomRole,
  onAssignPlayerToRoom,
  onStartChatWithPlayer,
  onOpenVendorConnect,
}: PlayersViewProps) {
  const preferredAdapter =
    adapters.find((a) => a.runtimeType === 'gemini_sdk' && a.status === 'ready') ??
    adapters.find((a) => a.status === 'ready') ??
    adapters[0];

  const makeBlankDraft = (): PlayerDraft => ({
    name: '',
    role: '',
    seniority: '',
    tags: [],
    description: '',
    adapterId: preferredAdapter?.id ?? 'adapter_manual_relay',
    model: preferredAdapter?.defaultModel ?? 'human-relay',
    reasoningLevel: preferredAdapter?.defaultLevel ?? 'auto',
    customModel: '',
    permissions: {
      canReadWorkspace: true,
      canProposeEdits: false,
      canRequestCommands: false,
      requiresApproval: true,
    },
    isSupervisor: false,
  });

  const fromPlayer = (p: PlayerProfile): PlayerDraft => {
    const adapter = adapters.find((a) => a.id === p.adapterId);
    const knownModels = adapter?.availableModels ?? [];
    const isCustom = Boolean(p.model && knownModels.length > 0 && !knownModels.includes(p.model));
    return {
      name: p.name,
      role: p.role,
      seniority: p.seniority ?? '',
      tags: Array.isArray(p.tags) ? [...p.tags] : [],
      description: p.description,
      adapterId: p.adapterId,
      model: isCustom ? '__custom__' : p.model,
      reasoningLevel: p.reasoningLevel ?? 'auto',
      customModel: isCustom ? p.model : '',
      permissions: { ...p.permissions },
      isSupervisor: Boolean(p.isSupervisor),
    };
  };

  const [selectedId, setSelectedId] = useState<string | 'new'>(players[0]?.id ?? 'new');
  const [draft, setDraft] = useState<PlayerDraft>(() =>
    players[0] ? fromPlayer(players[0]) : makeBlankDraft()
  );
  const [tagInput, setTagInput] = useState('');
  const [search, setSearch] = useState('');
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [assignMenuPlayerId, setAssignMenuPlayerId] = useState<string | null>(null);
  const [assignedToast, setAssignedToast] = useState<string | null>(null);

  const selectedPlayer = useMemo(
    () => (selectedId === 'new' ? null : players.find((p) => p.id === selectedId) ?? null),
    [players, selectedId]
  );

  const roleSuggestions = useMemo(() => {
    const existing = players.map((p) => p.role).filter(Boolean);
    return Array.from(new Set([...existing, ...customRoles, ...BUILT_IN_ROLES]));
  }, [players, customRoles]);

  const existingTagSuggestions = useMemo(() => {
    const set = new Set<string>();
    for (const p of players) {
      for (const t of p.tags ?? []) {
        if (t.trim()) set.add(t.trim());
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [players]);

  const commitTagsFromText = (raw: string, baseTags: string[]): string[] => {
    const pieces = raw
      .split(',')
      .map((t) => t.trim().replace(/^#+/, '').trim())
      .filter(Boolean);
    if (pieces.length === 0) return baseTags;
    const seen = new Set(baseTags.map((t) => t.toLowerCase()));
    const next = [...baseTags];
    for (const piece of pieces) {
      if (!seen.has(piece.toLowerCase())) {
        seen.add(piece.toLowerCase());
        next.push(piece);
      }
    }
    return next;
  };

  const addTagInput = () => {
    if (!tagInput.trim()) return;
    setDraft((prev) => ({
      ...prev,
      tags: commitTagsFromText(tagInput, prev.tags),
    }));
    setTagInput('');
  };

  const removeTag = (tagToRemove: string) => {
    setDraft((prev) => ({
      ...prev,
      tags: prev.tags.filter((t) => t !== tagToRemove),
    }));
  };

  const selectPlayer = (player: PlayerProfile) => {
    setSelectedId(player.id);
    setDraft(fromPlayer(player));
    setTagInput('');
    setError(null);
    setSavedNotice(null);
  };

  const startNewPlayer = () => {
    setSelectedId('new');
    setDraft(makeBlankDraft());
    setTagInput('');
    setError(null);
    setSavedNotice(null);
  };

  const filteredPlayers = useMemo(() => {
    const q = search.trim().toLowerCase().replace(/^#+/, '');
    if (!q) return players;
    return players.filter((p) => {
      return (
        p.name.toLowerCase().includes(q) ||
        (p.tags ?? []).some((t) => t.toLowerCase().includes(q)) ||
        p.role.toLowerCase().includes(q) ||
        (p.seniority ?? '').toLowerCase().includes(q) ||
        p.description.toLowerCase().includes(q) ||
        p.model.toLowerCase().includes(q)
      );
    });
  }, [players, search]);

  const directApiAdapters = useMemo(
    () =>
      adapters.filter(
        (a) =>
          a.runtimeType === 'openai_api' ||
          a.runtimeType === 'anthropic_api' ||
          a.runtimeType === 'gemini_sdk'
      ),
    [adapters]
  );

  const localRuntimeAdapters = useMemo(
    () =>
      adapters.filter(
        (a) =>
          a.runtimeType === 'codex_acp' ||
          a.runtimeType === 'claude_code_headless' ||
          a.runtimeType === 'antigravity_sdk' ||
          a.runtimeType === 'ollama_http'
      ),
    [adapters]
  );

  const manualAdapter = useMemo(
    () => adapters.find((a) => a.runtimeType === 'manual_relay'),
    [adapters]
  );

  const selectedAdapter = useMemo(
    () => adapters.find((a) => a.id === draft.adapterId) ?? adapters[0],
    [adapters, draft.adapterId]
  );

  const resolvedModel =
    draft.model === '__custom__'
      ? draft.customModel.trim() || selectedAdapter?.defaultModel || 'human-relay'
      : draft.model;

  const handleSelectAdapter = (adapterId: string) => {
    const nextAdapter = adapters.find((a) => a.id === adapterId);
    setDraft((prev) => ({
      ...prev,
      adapterId,
      model: nextAdapter?.defaultModel ?? prev.model,
      reasoningLevel: nextAdapter?.defaultLevel ?? 'auto',
      customModel: '',
    }));
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft.name.trim()) {
      setError('Give this player a name first.');
      return;
    }
    const cleanRole = draft.role.trim() || 'Specialist';
    const finalTags = commitTagsFromText(tagInput, draft.tags);
    setSaving(true);
    setError(null);
    setSavedNotice(null);
    try {
      if (!BUILT_IN_ROLES.includes(cleanRole as (typeof BUILT_IN_ROLES)[number]) && !customRoles.includes(cleanRole)) {
        await onAddCustomRole(cleanRole).catch(() => undefined);
      }

      if (selectedId === 'new') {
        const created = await onCreatePlayer({
          name: draft.name.trim(),
          role: cleanRole,
          seniority: draft.seniority.trim() || undefined,
          tags: finalTags,
          description: draft.description.trim(),
          adapterId: draft.adapterId,
          model: resolvedModel,
          reasoningLevel: draft.reasoningLevel,
          permissions: draft.permissions,
          isSupervisor: draft.isSupervisor,
        });
        setSelectedId(created.id);
        setDraft(fromPlayer(created));
        setTagInput('');
        setSavedNotice(`Created ${created.name}. Ready to assign to any chat.`);
      } else {
        await onUpdatePlayer(selectedId, {
          name: draft.name.trim(),
          role: cleanRole,
          seniority: draft.seniority.trim() || undefined,
          tags: finalTags,
          description: draft.description.trim(),
          adapterId: draft.adapterId,
          model: resolvedModel,
          reasoningLevel: draft.reasoningLevel,
          permissions: draft.permissions,
          isSupervisor: draft.isSupervisor,
          syncToRooms: true,
        });
        setDraft((prev) => ({ ...prev, tags: finalTags }));
        setTagInput('');
        setSavedNotice('Player saved and synced to linked chat seats.');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Unable to save player.');
    } finally {
      setSaving(false);
    }
  };

  const handleDuplicate = async (player: PlayerProfile) => {
    try {
      const created = await onCreatePlayer({
        name: `${player.name} (Copy)`,
        role: player.role,
        seniority: player.seniority,
        tags: player.tags ?? [],
        description: player.description,
        adapterId: player.adapterId,
        model: player.model,
        permissions: { ...player.permissions },
        isSupervisor: Boolean(player.isSupervisor),
      });
      selectPlayer(created);
      setSavedNotice(`Duplicated as ${created.name}.`);
      setError(null);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Unable to duplicate player.');
    }
  };

  const handleAssignRoom = async (player: PlayerProfile, roomId: string) => {
    const targetRoom = rooms.find((r) => r.id === roomId);
    try {
      await onAssignPlayerToRoom(player, roomId);
      setSavedNotice(`Added ${player.name} to chat.`);
      setError(null);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Unable to assign player to chat.');
    }
  };

  const roomsForPlayer = (playerId: string) =>
    rooms.filter((r) => r.agents.some((a) => a.playerId === playerId));

  return (
    <div className="flex-1 min-w-0 flex flex-col h-full bg-white overflow-hidden">
      {/* Top Bar */}
      <header className="h-14 shrink-0 px-6 border-b border-slate-200 flex items-center justify-between gap-4 bg-white">
        <div className="flex items-center gap-2 text-sm min-w-0">
          <span className="text-slate-400 whitespace-nowrap">Step 1</span>
          <span className="text-slate-300">/</span>
          <h1 className="font-display font-semibold text-slate-900 whitespace-nowrap">
            Players Roster
          </h1>
          <span className="hidden md:inline text-slate-300">·</span>
          <span className="hidden md:inline text-xs text-slate-500 truncate">
            Build reusable personas for any team or discipline, bind each to a model, and assign them to Chats
          </span>
        </div>

        <button
          type="button"
          onClick={startNewPlayer}
          className="h-8 inline-flex items-center gap-1.5 px-3.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0"
        >
          <UserPlus className="w-3.5 h-3.5" />
          <span>New Player</span>
        </button>
      </header>

      {assignedToast && (
        <div className="px-6 py-2 bg-emerald-50 border-b border-emerald-200 text-xs font-medium text-emerald-800 flex items-center justify-between">
          <span>{assignedToast}</span>
        </div>
      )}

      {/* Split Workspace: Left Directory + Right Editor */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        {/* Left Directory */}
        <section className="w-[380px] shrink-0 border-r border-slate-200 bg-slate-50/70 flex flex-col h-full overflow-hidden">
          <div className="p-4 border-b border-slate-200 shrink-0 bg-slate-50">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search players by name or #tag..."
                className="w-full pl-8 pr-8 py-2 text-xs bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch('')}
                  className="p-1 text-slate-400 hover:text-slate-700 absolute right-2 top-1/2 -translate-y-1/2 cursor-pointer"
                  aria-label="Clear search"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>

          <div className="flex-1 overflow-y-auto divide-y divide-slate-200/80">
            {filteredPlayers.length === 0 ? (
              <div className="p-8 text-center space-y-2">
                <p className="text-sm font-medium text-slate-700">No players match</p>
                <p className="text-xs text-slate-500">
                  Create a player for any role—marketing, finance, legal, strategy, research, or engineering—and bind it to an AI model.
                </p>
                <button
                  type="button"
                  onClick={startNewPlayer}
                  className="mt-2 inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-md cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Create Player</span>
                </button>
              </div>
            ) : (
              filteredPlayers.map((player) => {
                const adapter = adapters.find((a) => a.id === player.adapterId);
                const status = adapterStatusSummary(adapter);
                const linkedRooms = roomsForPlayer(player.id);
                const isSelected = selectedId === player.id;

                return (
                  <div
                    key={player.id}
                    onClick={() => selectPlayer(player)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') selectPlayer(player);
                    }}
                    className={`p-4 transition-colors cursor-pointer relative ${
                      isSelected ? 'bg-white' : 'bg-transparent hover:bg-white/70'
                    }`}
                  >
                    <div className="flex items-start gap-3">
                      <div
                        className={`w-9 h-9 rounded-lg flex items-center justify-center text-xs font-display font-semibold shrink-0 mt-0.5 ${
                          isSelected
                            ? 'bg-blue-600 text-white'
                            : 'bg-white border border-slate-200 text-slate-800'
                        }`}
                      >
                        {getInitials(player.name)}
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-display text-sm font-semibold text-slate-900 truncate">
                            {player.name}
                          </span>
                          <span className={`text-[11px] font-medium shrink-0 ${status.tone}`}>
                            {status.text}
                          </span>
                        </div>
                        <div className="text-xs text-slate-600 mt-0.5 flex items-center gap-1.5 flex-wrap">
                          <span className="font-medium text-slate-800">
                            {formatRoleWithSeniority(player.role, player.seniority)}
                          </span>
                          {linkedRooms.length > 0 && (
                            <>
                              <span aria-hidden="true" className="text-slate-300">
                                ·
                              </span>
                              <span className="text-slate-500 tabular-nums">
                                {linkedRooms.length} chat{linkedRooms.length === 1 ? '' : 's'}
                              </span>
                            </>
                          )}
                        </div>
                        <p className="text-xs text-slate-500 mt-1.5 line-clamp-2 leading-relaxed">
                          {player.description || 'No description added yet.'}
                        </p>
                        {player.tags && player.tags.length > 0 && (
                          <div className="mt-1.5 flex items-center gap-2 flex-wrap">
                            {player.tags.map((tag) => (
                              <button
                                key={tag}
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setSearch(`#${tag}`);
                                }}
                                className="text-[11px] font-mono text-slate-500 hover:text-blue-600 transition-colors cursor-pointer"
                                title={`Filter players tagged #${tag}`}
                              >
                                #{tag}
                              </button>
                            ))}
                          </div>
                        )}
                        <div className="mt-2 flex items-center justify-between gap-2 text-[11px] text-slate-500">
                          <span className="font-mono truncate">
                            {adapter?.provider ?? 'Adapter'} · {player.model}
                          </span>
                          <div className="relative shrink-0">
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setAssignMenuPlayerId((prev) =>
                                  prev === player.id ? null : player.id
                                );
                              }}
                              className="text-[11px] font-medium text-blue-600 hover:text-blue-700 cursor-pointer whitespace-nowrap"
                            >
                              + Assign to Chat
                            </button>
                            {assignMenuPlayerId === player.id && (
                              <div
                                onClick={(e) => e.stopPropagation()}
                                className="absolute right-0 top-full mt-1 w-60 bg-white border border-slate-200 rounded-lg shadow-lg py-1 z-30"
                              >
                                <div className="px-3 py-1.5 text-[11px] font-medium text-slate-500 border-b border-slate-100">
                                  Add {player.name} to a chat:
                                </div>
                                {rooms.map((r) => {
                                  const alreadyIn = r.agents.some((a) => a.playerId === player.id);
                                  return (
                                    <button
                                      key={r.id}
                                      type="button"
                                      onClick={() => void handleAssignRoom(player, r.id)}
                                      className="w-full text-left px-3 py-1.5 text-xs text-slate-700 hover:bg-slate-50 flex items-center justify-between gap-2 cursor-pointer"
                                    >
                                      <span className="truncate">{r.title}</span>
                                      {alreadyIn && (
                                        <span className="text-[10px] text-emerald-700 shrink-0">
                                          Seated
                                        </span>
                                      )}
                                    </button>
                                  );
                                })}
                                <div className="border-t border-slate-100 mt-1 pt-1">
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setAssignMenuPlayerId(null);
                                      onStartChatWithPlayer(player);
                                    }}
                                    className="w-full text-left px-3 py-1.5 text-xs font-medium text-blue-600 hover:bg-blue-50 cursor-pointer"
                                  >
                                    + Start New Chat with {player.name}
                                  </button>
                                </div>
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>

        {/* Right Studio Editor */}
        <section className="flex-1 min-w-0 overflow-y-auto bg-white">
          <form onSubmit={handleSave} className="max-w-3xl mx-auto px-8 py-7 space-y-8">
            <div className="flex items-start justify-between gap-4 flex-wrap pb-5 border-b border-slate-200">
              <div>
                <h2 className="font-display text-xl font-semibold text-slate-900">
                  {selectedId === 'new' ? 'Create New Player' : draft.name || 'Edit Player'}
                </h2>
                <p className="text-xs text-slate-500 mt-1">
                  Give this player a name, optional searchable tags, role, and description—then choose which AI provider and model powers them.
                </p>
              </div>
              {selectedPlayer && (
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => onStartChatWithPlayer(selectedPlayer)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md transition-colors cursor-pointer whitespace-nowrap"
                  >
                    <MessageSquarePlus className="w-3.5 h-3.5" />
                    <span>New Chat with Player</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDuplicate(selectedPlayer)}
                    className="p-1.5 text-slate-500 hover:text-slate-900 border border-slate-200 rounded-md hover:bg-slate-50 cursor-pointer"
                    title="Duplicate player"
                  >
                    <Copy className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      const remaining = players.filter((p) => p.id !== selectedPlayer.id);
                      await onDeletePlayer(selectedPlayer.id);
                      if (remaining[0]) {
                        selectPlayer(remaining[0]);
                      } else {
                        startNewPlayer();
                      }
                    }}
                    className="p-1.5 text-slate-400 hover:text-red-600 border border-slate-200 rounded-md hover:bg-red-50 cursor-pointer"
                    title="Delete player"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}
            </div>

            {/* Domain-neutral collaboration archetypes */}
            {selectedId === 'new' && (
              <div className="space-y-2">
                <div className="text-xs font-medium text-slate-600">
                  Optional starter archetypes (edit name, tags, and role freely):
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  {ARCHETYPE_PRESETS.map((preset) => (
                    <button
                      key={preset.label}
                      type="button"
                      onClick={() =>
                        setDraft((prev) => ({
                          ...prev,
                          name: preset.name,
                          role: preset.role,
                          seniority: preset.seniority,
                          tags: [...preset.tags],
                          description: preset.description,
                          permissions: {
                            ...prev.permissions,
                            canProposeEdits: preset.canProposeEdits,
                          },
                          isSupervisor: preset.isSupervisor,
                        }))
                      }
                      className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md transition-colors cursor-pointer whitespace-nowrap"
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Section 1: Identity, Optional Searchable Tags & Description */}
            <div className="space-y-4">
              <h3 className="font-display text-sm font-semibold text-slate-900">
                1. Player Identity, Tags & Description
              </h3>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">
                    Player Name
                  </label>
                  <input
                    type="text"
                    value={draft.name}
                    onChange={(e) => setDraft((p) => ({ ...p, name: e.target.value }))}
                    placeholder="e.g., Claire Morales, Jordan Park"
                    required
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">
                    Tags (optional, searchable)
                  </label>
                  <div className="flex items-center gap-1.5">
                    <input
                      type="text"
                      list="quorum-tag-suggestions"
                      value={tagInput}
                      onChange={(e) => setTagInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ',') {
                          e.preventDefault();
                          addTagInput();
                        }
                      }}
                      placeholder="Type a tag and press Enter (e.g., legal, pricing)"
                      className="flex-1 min-w-0 px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
                    />
                    <button
                      type="button"
                      onClick={addTagInput}
                      disabled={!tagInput.trim()}
                      className="px-3 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 disabled:opacity-40 rounded-lg transition-colors cursor-pointer whitespace-nowrap shrink-0"
                    >
                      + Tag
                    </button>
                  </div>
                  <datalist id="quorum-tag-suggestions">
                    {existingTagSuggestions.map((t) => (
                      <option key={t} value={t} />
                    ))}
                  </datalist>
                  {draft.tags.length > 0 && (
                    <div className="mt-2 flex items-center gap-2 flex-wrap">
                      {draft.tags.map((tag) => (
                        <button
                          key={tag}
                          type="button"
                          onClick={() => removeTag(tag)}
                          className="inline-flex items-center gap-1 text-xs font-mono text-slate-700 hover:text-red-600 transition-colors cursor-pointer"
                          title={`Remove #${tag}`}
                        >
                          <span>#{tag}</span>
                          <X className="w-3 h-3" />
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">
                    Role / Title (any profession)
                  </label>
                  <input
                    type="text"
                    list="quorum-role-suggestions"
                    value={draft.role}
                    onChange={(e) => setDraft((p) => ({ ...p, role: e.target.value }))}
                    placeholder="e.g., Marketing Lead, Tax Advisor, Senior Developer"
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
                  />
                  <datalist id="quorum-role-suggestions">
                    {roleSuggestions.map((r) => (
                      <option key={r} value={r} />
                    ))}
                  </datalist>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">
                    Seniority / Level (optional)
                  </label>
                  <select
                    value={draft.seniority}
                    onChange={(e) => setDraft((p) => ({ ...p, seniority: e.target.value }))}
                    className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
                  >
                    <option value="">No specific level</option>
                    {SENIORITY_LEVELS.map((lvl) => (
                      <option key={lvl} value={lvl}>
                        {lvl}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1.5">
                  Description & Persona Instructions
                </label>
                <textarea
                  value={draft.description}
                  onChange={(e) => setDraft((p) => ({ ...p, description: e.target.value }))}
                  rows={4}
                  placeholder="Describe this player's expertise, perspective, tone, and how they work with other players (e.g., drafts initial campaign copy, challenges budget assumptions, reviews junior work for edge cases)..."
                  className="w-full px-3.5 py-2.5 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600 resize-y"
                />
              </div>
            </div>

            {/* Section 2: Assign AI Agent Provider + Dependent Model Dropdown */}
            <div className="pt-6 border-t border-slate-200 space-y-4">
              <div className="flex items-start justify-between gap-4">
                <div>
                  <h3 className="font-display text-sm font-semibold text-slate-900">
                    2. Assign AI Agent & Model
                  </h3>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Pick a provider or runtime—the model selector automatically updates to match it.
                  </p>
                </div>
                {selectedAdapter && selectedAdapter.runtimeType !== 'manual_relay' && (
                  <button
                    type="button"
                    onClick={() => onOpenVendorConnect(selectedAdapter.id)}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0"
                  >
                    <LogIn className="w-3.5 h-3.5" />
                    <span>
                      {selectedAdapter.status === 'ready' ? 'Connection Details' : 'Connect Provider'}
                    </span>
                  </button>
                )}
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">
                    AI Agent / Provider
                  </label>
                  <select
                    value={draft.adapterId}
                    onChange={(e) => handleSelectAdapter(e.target.value)}
                    className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
                  >
                    {directApiAdapters.length > 0 && (
                      <optgroup label="Direct Cloud APIs (No Local CLI)">
                        {directApiAdapters.map((ad) => (
                          <option key={ad.id} value={ad.id}>
                            {ad.name} — {adapterStatusSummary(ad).text}
                          </option>
                        ))}
                      </optgroup>
                    )}
                    {localRuntimeAdapters.length > 0 && (
                      <optgroup label="Local Official Runtimes (BYO Subscription / Local)">
                        {localRuntimeAdapters.map((ad) => (
                          <option key={ad.id} value={ad.id}>
                            {ad.name} — {adapterStatusSummary(ad).text}
                          </option>
                        ))}
                      </optgroup>
                    )}
                    {manualAdapter && (
                      <optgroup label="Neutral Human Conductor">
                        <option value={manualAdapter.id}>
                          {manualAdapter.name} — {adapterStatusSummary(manualAdapter).text}
                        </option>
                      </optgroup>
                    )}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">
                    Model
                  </label>
                  <select
                    value={draft.model}
                    onChange={(e) => {
                      const val = e.target.value;
                      if (val === '__custom__') {
                        setDraft((p) => ({
                          ...p,
                          model: '__custom__',
                          customModel: p.customModel || selectedAdapter?.defaultModel || '',
                        }));
                      } else {
                        setDraft((p) => ({ ...p, model: val, customModel: '' }));
                      }
                    }}
                    className="w-full px-3 py-2 text-sm font-mono bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
                  >
                    {(selectedAdapter?.availableModels ?? []).map((modelId) => (
                      <option key={modelId} value={modelId}>
                        {modelId}
                      </option>
                    ))}
                    <option value="__custom__">Custom model ID...</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">
                    Model Level / Effort
                  </label>
                  <select
                    value={draft.reasoningLevel}
                    onChange={(e) =>
                      setDraft((p) => ({
                        ...p,
                        reasoningLevel: e.target.value as ReasoningLevel,
                      }))
                    }
                    className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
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

              {draft.model === '__custom__' && (
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1.5">
                    Custom Model ID
                  </label>
                  <input
                    type="text"
                    value={draft.customModel}
                    onChange={(e) => setDraft((p) => ({ ...p, customModel: e.target.value }))}
                    placeholder="Enter exact model ID (e.g., gpt-4.1, claude-opus-4-20250514, llama3.2)"
                    className="w-full px-3 py-2 text-xs font-mono bg-white border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
                  />
                </div>
              )}

              {selectedAdapter && (
                <div className="flex items-center gap-2 text-xs text-slate-500 flex-wrap">
                  <span className={`font-medium ${adapterStatusSummary(selectedAdapter).tone}`}>
                    {adapterStatusSummary(selectedAdapter).text}
                  </span>
                  <span aria-hidden="true" className="text-slate-300">
                    ·
                  </span>
                  <span>{selectedAdapter.statusDetail}</span>
                </div>
              )}
            </div>

            {/* Section 3: Permissions */}
            <div className="pt-6 border-t border-slate-200 space-y-3">
              <h3 className="font-display text-sm font-semibold text-slate-900">
                3. Workspace Permissions & Supervision
              </h3>
              <div className="space-y-2">
                <label className="flex items-center gap-2.5 text-xs text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={draft.permissions.canReadWorkspace}
                    onChange={(e) =>
                      setDraft((p) => ({
                        ...p,
                        permissions: { ...p.permissions, canReadWorkspace: e.target.checked },
                      }))
                    }
                    className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                  />
                  <span>Can read documents and files attached to a chat</span>
                </label>
                <label className="flex items-center gap-2.5 text-xs text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={draft.permissions.canProposeEdits}
                    onChange={(e) =>
                      setDraft((p) => ({
                        ...p,
                        permissions: { ...p.permissions, canProposeEdits: e.target.checked },
                      }))
                    }
                    className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                  />
                  <span>Can propose file updates (always routed through human approval gate)</span>
                </label>
                <label className="flex items-center gap-2.5 text-xs text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={draft.isSupervisor}
                    onChange={(e) => setDraft((p) => ({ ...p, isSupervisor: e.target.checked }))}
                    className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                  />
                  <span>Eligible as Lead / Supervisor seat when reviewing or coordinating other players</span>
                </label>
              </div>
            </div>

            {error && <p className="text-xs font-medium text-red-600">{error}</p>}
            {savedNotice && <p className="text-xs font-medium text-emerald-700">{savedNotice}</p>}

            <div className="pt-4 border-t border-slate-200 flex items-center justify-between gap-3 flex-wrap">
              <span className="text-xs text-slate-500">
                {selectedId === 'new'
                  ? 'Saved locally to your Quorum roster.'
                  : 'Changes automatically update linked seats in active chats.'}
              </span>
              <button
                type="submit"
                disabled={saving}
                className="px-5 py-2 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
              >
                {saving
                  ? 'Saving...'
                  : selectedId === 'new'
                    ? 'Create Player'
                    : 'Save Player Changes'}
              </button>
            </div>
          </form>
        </section>
      </div>
    </div>
  );
}
