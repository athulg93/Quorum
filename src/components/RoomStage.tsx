import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  FileCode2,
  FileText,
  FolderPlus,
  Maximize2,
  Minimize2,
  PanelLeft,
  PanelRight,
  Paperclip,
  Play,
  Plus,
  Send,
  ShieldAlert,
  SkipForward,
  SlidersHorizontal,
  Square,
  Trash2,
  Upload,
  UserPlus,
  X,
} from 'lucide-react';
import { api } from '../api/client';
import {
  COLLABORATION_MODES,
  REASONING_LEVEL_OPTIONS,
  type AgentInstance,
  type ApprovalRequest,
  type Artifact,
  type CollaborationMode,
  type Message,
  type ProviderAdapterConfig,
  type QueuedTurn,
  type ReasoningLevel,
  type Room,
  type WorkflowDefinition,
  type WorkspaceFileEntry,
} from '../shared/types';
import { MarkdownContent } from './MarkdownContent';
import type { InspectorTab } from './InspectorDrawer';

interface RoomStageProps {
  room: Room;
  adapters: ProviderAdapterConfig[];
  workflows: WorkflowDefinition[];
  artifacts: Artifact[];
  approvals: ApprovalRequest[];
  workspaceFiles: WorkspaceFileEntry[];
  onWorkspaceFilesUpdated?: (files: WorkspaceFileEntry[]) => void;
  leftSidebarOpen: boolean;
  inspectorOpen: boolean;
  isFocusMode: boolean;
  onToggleLeftSidebar: () => void;
  onToggleInspector: () => void;
  onToggleFocusMode: () => void;
  onOpenInspectorTab: (tab: InspectorTab) => void;
  onOpenAssignPlayers: () => void;
  onEditAgent: (agent: AgentInstance) => void;
  onQuickSwapAdapter: (agentId: string, adapterId: string) => Promise<void>;
  onQuickSwapModel: (agentId: string, model: string) => Promise<void>;
  onQuickSwapLevel: (agentId: string, level: ReasoningLevel) => Promise<void>;
  onUpdateRoom: (
    patch: Partial<
      Pick<
        Room,
        'mode' | 'customWorkflowId' | 'sharedContext' | 'attachedWorkspaceFiles' | 'turnQueue'
      >
    >
  ) => Promise<void>;
  onSendMessage: (payload: {
    content: string;
    mentionedAgentIds?: string[];
    autoRun?: boolean;
    stepOnly?: boolean;
  }) => Promise<void>;
  onPromptAgent: (payload: {
    agentId: string;
    directive?: string;
    handoffFromMessageId?: string;
  }) => Promise<void>;
  onConductQueue: (action: 'step' | 'run' | 'clear') => Promise<void>;
  onSubmitRelay: (content: string, continueQueue: boolean) => Promise<void>;
  onInterrupt: () => Promise<void>;
  onResolveApproval: (
    approvalId: string,
    decision: 'approved' | 'rejected' | 'revision_requested',
    note?: string,
    resumeQueue?: boolean
  ) => Promise<void>;
}

const PRIMARY_FLOW_MODES: Array<{ id: CollaborationMode; label: string }> = [
  { id: 'manual_conductor', label: 'You Direct' },
  { id: 'sequential', label: 'In Order' },
  { id: 'parallel', label: 'All at Once' },
  { id: 'debate', label: 'Debate' },
  { id: 'human_in_the_loop', label: 'Approval Gate' },
];

const EXTRA_FLOW_MODES: CollaborationMode[] = [
  'roundtable',
  'supervisor',
  'consensus',
  'custom',
];

function formatRoleLabel(role?: string, seniority?: string): string {
  if (!role) return '';
  if (!seniority) return role;
  return role.toLowerCase().includes(seniority.toLowerCase()) ? role : `${seniority} ${role}`;
}

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function DiffPreview({ before, after }: { before?: string; after?: string }) {
  if (!after) return null;
  const oldLines = (before ?? '').split('\n');
  const newLines = after.split('\n');
  const oldSet = new Set(oldLines);
  const newSet = new Set(newLines);

  const displayLines: { kind: 'same' | 'add' | 'del'; text: string }[] = [];
  if (before) {
    for (const line of oldLines) {
      if (!newSet.has(line) && line.trim()) {
        displayLines.push({ kind: 'del', text: line });
      }
    }
  }
  for (const line of newLines) {
    if (!before || !oldSet.has(line)) {
      displayLines.push({ kind: 'add', text: line });
    } else {
      displayLines.push({ kind: 'same', text: line });
    }
  }

  return (
    <div className="rounded-lg border border-slate-200 bg-slate-50 overflow-hidden">
      <div className="px-3 py-1.5 bg-white border-b border-slate-200 flex items-center justify-between text-[11px] font-mono text-slate-500">
        <span>{before ? 'Proposed workspace diff' : 'New workspace file preview'}</span>
        <span className="tabular-nums">{newLines.length} lines</span>
      </div>
      <pre className="max-h-56 overflow-auto p-2.5 text-[12px] font-mono leading-relaxed">
        {displayLines.slice(0, 120).map((row, idx) => (
          <div
            key={idx}
            className={
              row.kind === 'add'
                ? 'bg-emerald-50 text-emerald-900 px-1.5'
                : row.kind === 'del'
                  ? 'bg-red-50 text-red-900 px-1.5 line-through'
                  : 'text-slate-600 px-1.5'
            }
          >
            <span className="select-none inline-block w-4 text-slate-400">
              {row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ' '}
            </span>
            {row.text}
          </div>
        ))}
      </pre>
    </div>
  );
}

export function RoomStage({
  room,
  adapters,
  workflows,
  artifacts,
  approvals,
  workspaceFiles,
  onWorkspaceFilesUpdated,
  leftSidebarOpen,
  inspectorOpen,
  isFocusMode,
  onToggleLeftSidebar,
  onToggleInspector,
  onToggleFocusMode,
  onOpenInspectorTab,
  onOpenAssignPlayers,
  onEditAgent,
  onQuickSwapAdapter,
  onQuickSwapModel,
  onQuickSwapLevel,
  onUpdateRoom,
  onSendMessage,
  onPromptAgent,
  onConductQueue,
  onSubmitRelay,
  onInterrupt,
  onResolveApproval,
}: RoomStageProps) {
  const [composerText, setComposerText] = useState('');
  const [selectedTargetIds, setSelectedTargetIds] = useState<string[]>([]);
  const [pacing, setPacing] = useState<'auto' | 'step'>('auto');
  const [contextExpanded, setContextExpanded] = useState(false);
  const [contextDraft, setContextDraft] = useState(room.sharedContext);
  const [askNextOpen, setAskNextOpen] = useState(false);
  const [handoffSourceMsgId, setHandoffSourceMsgId] = useState<string | null>(null);
  const [handoffNote, setHandoffNote] = useState('');
  const [seatPopoverId, setSeatPopoverId] = useState<string | null>(null);
  const [queueMenuOpen, setQueueMenuOpen] = useState(false);
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const [importingFiles, setImportingFiles] = useState(false);
  const [attachStatus, setAttachStatus] = useState<string | null>(null);
  const [approvalNotes, setApprovalNotes] = useState<Record<string, string>>({});
  const [relayReply, setRelayReply] = useState('');
  const [relayPacketExpanded, setRelayPacketExpanded] = useState(false);
  const [copiedRelay, setCopiedRelay] = useState(false);
  const [busyAction, setBusyAction] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const feedEndRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setContextDraft(room.sharedContext);
    setSelectedTargetIds([]);
    setSeatPopoverId(null);
    setAskNextOpen(false);
    setAttachMenuOpen(false);
    setAttachStatus(null);
    setHandoffSourceMsgId(null);
    setRelayReply('');
    setActionError(null);
  }, [room.id]);

  const handleToggleAttachedFile = async (filePath: string) => {
    const active = room.attachedWorkspaceFiles.includes(filePath);
    const next = active
      ? room.attachedWorkspaceFiles.filter((p) => p !== filePath)
      : [...room.attachedWorkspaceFiles, filePath];
    await onUpdateRoom({ attachedWorkspaceFiles: next });
  };

  const handleImportLocalFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;

    const MAX_FILE_BYTES = 256 * 1024;
    const MAX_IMPORT_FILES = 40;
    const IGNORED_SEGMENTS = new Set([
      'node_modules',
      '.git',
      'dist',
      'dist-server',
      'release',
      '.next',
      '.quorum-data',
    ]);

    setImportingFiles(true);
    setAttachMenuOpen(false);
    setAttachStatus(null);
    setActionError(null);

    const attachedNow: string[] = [];
    let skipped = 0;
    let latestFiles: WorkspaceFileEntry[] | null = null;

    try {
      for (const file of Array.from(fileList)) {
        if (attachedNow.length >= MAX_IMPORT_FILES) {
          skipped += 1;
          continue;
        }
        const rawPath = (
          (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name
        )
          .replace(/\\/g, '/')
          .replace(/^(\.\/|\/)+/, '');
        const segments = rawPath.split('/').filter(Boolean);
        if (
          segments.length === 0 ||
          segments.some((seg) => seg === '..' || IGNORED_SEGMENTS.has(seg)) ||
          file.size > MAX_FILE_BYTES
        ) {
          skipped += 1;
          continue;
        }

        const content = await file.text();
        if (content.includes('\u0000')) {
          skipped += 1;
          continue;
        }

        const res = await api.saveWorkspaceFile(segments.join('/'), content);
        latestFiles = res.files;
        attachedNow.push(res.file.path);
      }

      if (latestFiles) {
        onWorkspaceFilesUpdated?.(latestFiles);
      }
      if (attachedNow.length > 0) {
        const merged = Array.from(new Set([...room.attachedWorkspaceFiles, ...attachedNow]));
        await onUpdateRoom({ attachedWorkspaceFiles: merged });
        setAttachStatus(
          `Attached ${attachedNow.length} file${attachedNow.length === 1 ? '' : 's'}${
            skipped > 0 ? ` (${skipped} skipped: ignored, binary, >256 KB, or over 40-file cap)` : ''
          }.`
        );
      } else {
        setActionError(
          skipped > 0
            ? `No eligible text files imported (${skipped} skipped: ignored folder, binary, or >256 KB).`
            : 'No files selected.'
        );
      }
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : 'Unable to import local file(s).');
    } finally {
      setImportingFiles(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
      if (folderInputRef.current) folderInputRef.current.value = '';
    }
  };

  useEffect(() => {
    feedEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [room.messages.length, room.pendingRelay?.id]);

  const pendingApprovals = useMemo(
    () => approvals.filter((a) => a.roomId === room.id && a.status === 'pending'),
    [approvals, room.id]
  );

  // Detect active @mention query at end of composer text
  const mentionQuery = useMemo(() => {
    const match = composerText.match(/@([a-zA-Z0-9_ -]*)$/);
    return match ? match[1].toLowerCase() : null;
  }, [composerText]);

  const matchingAgents = useMemo(() => {
    if (mentionQuery === null) return [];
    return room.agents.filter(
      (a) =>
        a.name.toLowerCase().includes(mentionQuery) ||
        a.role.toLowerCase().includes(mentionQuery) ||
        (a.seniority ?? '').toLowerCase().includes(mentionQuery)
    );
  }, [mentionQuery, room.agents]);

  const extractMentionedIds = (text: string): string[] => {
    const ids: string[] = [];
    for (const ag of room.agents) {
      const escaped = ag.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(`@${escaped}\\b`, 'i');
      if (regex.test(text)) {
        ids.push(ag.id);
      }
    }
    return ids;
  };

  const insertMention = (agentName: string) => {
    setComposerText((prev) => prev.replace(/@[a-zA-Z0-9_ -]*$/, `@${agentName} `));
    composerRef.current?.focus();
  };

  const toggleTargetPlayer = (agentId: string) => {
    setSelectedTargetIds((prev) =>
      prev.includes(agentId) ? prev.filter((id) => id !== agentId) : [...prev, agentId]
    );
  };

  const effectiveTargetIds = useMemo(() => {
    const validSelected = selectedTargetIds.filter((id) =>
      room.agents.some((a) => a.id === id)
    );
    const mentioned = extractMentionedIds(composerText);
    return Array.from(new Set([...validSelected, ...mentioned]));
  }, [selectedTargetIds, composerText, room.agents]);

  const handleSend = async (overrideAutoRun?: boolean) => {
    const draft = composerText;
    const text = draft.trim();
    if (!text) return;
    const targets = effectiveTargetIds;
    const autoRun = overrideAutoRun !== undefined ? overrideAutoRun : true;
    const stepOnly = pacing === 'step' && room.mode !== 'manual_conductor';
    setBusyAction(true);
    setActionError(null);
    try {
      await onSendMessage({
        content: text,
        mentionedAgentIds: targets.length > 0 ? targets : undefined,
        autoRun,
        stepOnly,
      });
      setComposerText((current) => (current === draft ? '' : current));
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : 'Unable to send message.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleQueueAddAgent = async (agentId: string) => {
    const ag = room.agents.find((a) => a.id === agentId);
    if (!ag) return;
    const roleLabel = formatRoleLabel(ag.role, ag.seniority);
    const nextTurn: QueuedTurn = {
      id: `qt_${Math.random().toString(36).slice(2, 9)}`,
      type: 'agent',
      agentId: ag.id,
      label: `${ag.name} (${roleLabel})`,
      directive: `Contribute your ${roleLabel} perspective based on the latest discussion and chat brief.`,
    };
    await onUpdateRoom({ turnQueue: [...room.turnQueue, nextTurn] });
    setQueueMenuOpen(false);
  };

  const handleQueueAddGate = async () => {
    const gate: QueuedTurn = {
      id: `qt_${Math.random().toString(36).slice(2, 9)}`,
      type: 'approval_gate',
      label: 'Human Approval Checkpoint',
      directive: 'Pause execution here for human review before continuing to the next turn.',
    };
    await onUpdateRoom({ turnQueue: [...room.turnQueue, gate] });
    setQueueMenuOpen(false);
  };

  const handleMoveQueueItem = async (idx: number, delta: -1 | 1) => {
    const target = idx + delta;
    if (target < 0 || target >= room.turnQueue.length) return;
    const copy = [...room.turnQueue];
    const [item] = copy.splice(idx, 1);
    copy.splice(target, 0, item);
    await onUpdateRoom({ turnQueue: copy });
  };

  const handleRemoveQueueItem = async (id: string) => {
    await onUpdateRoom({ turnQueue: room.turnQueue.filter((q) => q.id !== id) });
  };

  const handleCopyRelayPrompt = async () => {
    if (!room.pendingRelay) return;
    try {
      await navigator.clipboard.writeText(room.pendingRelay.assembledPrompt);
      setCopiedRelay(true);
      setTimeout(() => setCopiedRelay(false), 1600);
    } catch {
      // Clipboard unavailable
    }
  };

  const activeModeMeta =
    COLLABORATION_MODES.find((m) => m.id === room.mode) ?? COLLABORATION_MODES[0];
  const isRunning = room.runState === 'running';
  const isExtraMode = EXTRA_FLOW_MODES.includes(room.mode);

  const statusText =
    room.runState === 'running'
      ? 'Running turn'
      : room.runState === 'awaiting_approval'
        ? 'Approval gate paused'
        : room.runState === 'awaiting_manual_relay'
          ? 'Waiting for manual relay'
          : room.runState === 'interrupted'
            ? 'Stopped'
            : `${room.agents.length} player${room.agents.length === 1 ? '' : 's'}`;

  const statusColor =
    room.runState === 'running'
      ? 'text-blue-700'
      : room.runState === 'awaiting_approval' || room.runState === 'awaiting_manual_relay'
        ? 'text-amber-700'
        : room.runState === 'interrupted'
          ? 'text-red-700'
          : 'text-slate-500';

  const sendButtonLabel = useMemo(() => {
    if (effectiveTargetIds.length === 1) {
      const target = room.agents.find((a) => a.id === effectiveTargetIds[0]);
      return target ? `Ask ${target.name}` : 'Send & Prompt';
    }
    if (effectiveTargetIds.length > 1) {
      return `Ask ${effectiveTargetIds.length} Players`;
    }
    if (room.mode === 'manual_conductor') {
      return 'Post to Everyone';
    }
    if (pacing === 'step') {
      return `Start Step 1 (${activeModeMeta.shortLabel})`;
    }
    return `Run ${activeModeMeta.shortLabel}`;
  }, [effectiveTargetIds, room.agents, room.mode, pacing, activeModeMeta.shortLabel]);

  const renderMessageRow = (msg: Message) => {
    const isHuman = msg.senderType === 'human';
    const isSystem = msg.senderType === 'system';
    const linkedArtifact = msg.artifactId
      ? artifacts.find((a) => a.id === msg.artifactId)
      : undefined;
    const seatMatch = room.agents.find((a) => a.id === msg.senderId);

    if (isSystem) {
      return (
        <div key={msg.id} className="py-3 px-4 bg-slate-50/80 border border-slate-200 rounded-lg">
          <div className="flex items-center justify-between gap-2 text-xs text-slate-500 mb-1">
            <span className="font-semibold text-slate-800">{msg.senderName}</span>
            <span className="font-mono tabular-nums">{formatTime(msg.createdAt)}</span>
          </div>
          <MarkdownContent content={msg.content} />
        </div>
      );
    }

    const initials = msg.senderName
      .split(/\s+/)
      .map((s) => s[0])
      .join('')
      .slice(0, 2)
      .toUpperCase();

    const displayRole = formatRoleLabel(msg.role, seatMatch?.seniority);

    return (
      <article key={msg.id} className="py-5 first:pt-2 group">
        <div className="flex items-start gap-3.5">
          <div
            className={`w-8 h-8 rounded-lg flex items-center justify-center text-xs font-display font-semibold shrink-0 mt-0.5 ${
              isHuman
                ? 'bg-slate-900 text-white'
                : 'bg-slate-100 text-slate-800 border border-slate-200'
            }`}
          >
            {initials}
          </div>

          <div className="flex-1 min-w-0">
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <div className="flex items-center gap-1.5 flex-wrap text-xs text-slate-500">
                <span className="font-display text-sm font-semibold text-slate-900">
                  {msg.senderName}
                </span>
                {displayRole && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-medium text-slate-700">{displayRole}</span>
                  </>
                )}
                {msg.model && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono text-[11px] text-slate-500">{msg.model}</span>
                  </>
                )}
                {msg.roundLabel && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>{msg.roundLabel}</span>
                  </>
                )}
                <span aria-hidden="true">·</span>
                <span className="font-mono tabular-nums">{formatTime(msg.createdAt)}</span>
                {msg.status === 'streaming' && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="text-blue-600 font-medium">Streaming</span>
                  </>
                )}
                {msg.status === 'interrupted' && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="text-red-600 font-medium">Stopped</span>
                  </>
                )}
                {msg.status === 'error' && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="text-red-600 font-medium">Error</span>
                  </>
                )}
              </div>
            </div>

            <div className="mt-2">
              <MarkdownContent content={msg.content || (msg.status === 'streaming' ? '…' : '')} />
            </div>

            {(linkedArtifact ||
              msg.usage ||
              (msg.attachedFiles && msg.attachedFiles.length > 0) ||
              room.agents.length > 0) && (
              <div className="mt-3 flex items-center justify-between gap-3 flex-wrap text-xs text-slate-500">
                <div className="flex items-center gap-3 flex-wrap">
                  {linkedArtifact && (
                    <button
                      type="button"
                      onClick={() => onOpenInspectorTab('artifacts')}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-md transition-colors cursor-pointer"
                    >
                      <FileCode2 className="w-3.5 h-3.5" />
                      <span>Inspect Artifact: {linkedArtifact.title}</span>
                    </button>
                  )}
                  {msg.attachedFiles && msg.attachedFiles.length > 0 && (
                    <span className="font-mono text-[11px] text-slate-500">
                      Files: {msg.attachedFiles.join(', ')}
                    </span>
                  )}
                  {msg.usage?.durationMs && (
                    <span className="font-mono text-[11px] tabular-nums text-slate-400">
                      {(msg.usage.durationMs / 1000).toFixed(1)}s
                      {msg.usage.outputTokens ? ` · ${msg.usage.outputTokens} tok` : ''}
                    </span>
                  )}
                </div>

                {room.agents.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setHandoffSourceMsgId(msg.id);
                      setQueueMenuOpen(false);
                      setAskNextOpen(true);
                    }}
                    className={`inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium rounded transition-colors cursor-pointer whitespace-nowrap ${
                      handoffSourceMsgId === msg.id && askNextOpen
                        ? 'bg-blue-50 text-blue-700 border border-blue-200'
                        : 'text-slate-400 hover:text-slate-800 hover:bg-slate-100'
                    }`}
                    title={`Select ${msg.senderName}'s message in the bottom Ask Next Player bar`}
                  >
                    <span>Reply to this</span>
                    <ArrowRight className="w-3 h-3" />
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </article>
    );
  };

  const handleRelaySubmit = async (continueQueue: boolean) => {
    const draft = relayReply;
    if (!draft.trim()) return;
    setBusyAction(true);
    setActionError(null);
    try {
      await onSubmitRelay(draft, continueQueue);
      setRelayReply((current) => (current === draft ? '' : current));
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : 'Unable to submit relay response.');
    } finally {
      setBusyAction(false);
    }
  };

  return (
    <div className="flex-1 min-w-0 flex flex-col h-full bg-white">
      {/* Contextual Top Bar */}
      <header className="h-14 shrink-0 px-4 border-b border-slate-200 flex items-center justify-between gap-3 bg-white">
        <div className="min-w-0 flex items-center gap-2 text-sm">
          <button
            type="button"
            onClick={onToggleLeftSidebar}
            className={`h-8 w-8 inline-flex items-center justify-center rounded-md border transition-colors cursor-pointer shrink-0 ${
              leftSidebarOpen
                ? 'bg-slate-100 border-slate-300 text-slate-900'
                : 'bg-white border-slate-200 text-slate-600 hover:text-slate-900'
            }`}
            title={leftSidebarOpen ? 'Hide left sidebar' : 'Show left sidebar'}
            aria-label={leftSidebarOpen ? 'Hide left sidebar' : 'Show left sidebar'}
          >
            <PanelLeft className="w-3.5 h-3.5" />
          </button>
          <span className="text-slate-400 whitespace-nowrap shrink-0">Chats</span>
          <span className="text-slate-300">/</span>
          <h1 className="font-display font-semibold text-slate-900 truncate">{room.title}</h1>
          <span className="hidden lg:inline text-slate-300">·</span>
          <span className={`hidden lg:inline text-xs font-medium whitespace-nowrap ${statusColor}`}>
            {statusText}
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {isRunning ? (
            <button
              type="button"
              onClick={() => void onInterrupt()}
              className="h-8 inline-flex items-center gap-1.5 px-3 text-xs font-medium text-white bg-red-600 hover:bg-red-700 rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <Square className="w-3 h-3 fill-current" />
              <span>Stop Run</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={onOpenAssignPlayers}
              className="h-8 inline-flex items-center gap-1.5 px-3 text-xs font-medium text-slate-800 bg-white hover:bg-slate-50 border border-slate-200 rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <UserPlus className="w-3.5 h-3.5 text-blue-600" />
              <span>Assign Players</span>
            </button>
          )}

          <button
            type="button"
            onClick={onToggleFocusMode}
            className={`h-8 px-2.5 inline-flex items-center gap-1.5 text-xs font-medium rounded-md border transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
              isFocusMode
                ? 'bg-slate-900 border-slate-900 text-white hover:bg-slate-800'
                : 'bg-white border-slate-200 text-slate-700 hover:text-slate-900 hover:bg-slate-50'
            }`}
            title={
              isFocusMode
                ? 'Exit Focus Mode and show side panels (Ctrl/Cmd + \\)'
                : 'Hide both left and right panels for full chat focus (Ctrl/Cmd + \\)'
            }
          >
            {isFocusMode ? (
              <Minimize2 className="w-3.5 h-3.5" />
            ) : (
              <Maximize2 className="w-3.5 h-3.5" />
            )}
            <span className="hidden sm:inline">{isFocusMode ? 'Exit Focus' : 'Focus'}</span>
          </button>

          <button
            type="button"
            onClick={onToggleInspector}
            className={`h-8 w-8 inline-flex items-center justify-center rounded-md border transition-colors cursor-pointer shrink-0 ${
              inspectorOpen
                ? 'bg-slate-100 border-slate-300 text-slate-900'
                : 'bg-white border-slate-200 text-slate-600 hover:text-slate-900'
            }`}
            title={inspectorOpen ? 'Hide right inspector' : 'Show right inspector'}
            aria-label={inspectorOpen ? 'Hide right inspector' : 'Show right inspector'}
          >
            <PanelRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </header>

      {/* Seated Players Strip + Quick Model Switcher + Shared Context Toggle */}
      <div className="border-b border-slate-200 bg-slate-50/70 px-5 py-2 shrink-0">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 overflow-x-auto py-0.5 min-w-0">
            <span className="text-[11px] font-medium text-slate-500 whitespace-nowrap shrink-0">
              In this chat:
            </span>
            {room.agents.map((ag) => {
              const ad = adapters.find((a) => a.id === ag.adapterId);
              const isOpen = seatPopoverId === ag.id;
              const modelOptions = Array.from(
                new Set([...(ad?.availableModels ?? []), ag.model].filter(Boolean))
              );
              const roleLabel = formatRoleLabel(ag.role, ag.seniority);

              return (
                <div key={ag.id} className="relative shrink-0">
                  <button
                    type="button"
                    onClick={() => setSeatPopoverId(isOpen ? null : ag.id)}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs rounded-md border transition-colors cursor-pointer whitespace-nowrap ${
                      isOpen
                        ? 'bg-blue-50 border-blue-400 text-blue-900'
                        : 'bg-white border-slate-200 text-slate-800 hover:border-slate-300'
                    }`}
                  >
                    <span className="font-semibold">{ag.name}</span>
                    <span className="text-slate-300" aria-hidden="true">
                      ·
                    </span>
                    <span className="text-slate-600">{roleLabel}</span>
                    <span className="text-slate-300" aria-hidden="true">
                      ·
                    </span>
                    <span className="font-mono text-[11px] text-slate-500">
                      {ag.model}
                      {ag.reasoningLevel && ag.reasoningLevel !== 'auto'
                        ? ` · ${ag.reasoningLevel}`
                        : ''}
                    </span>
                    <ChevronDown className="w-3 h-3 text-slate-400" />
                  </button>

                  {isOpen && (
                    <div className="absolute left-0 top-full mt-1.5 w-72 bg-white border border-slate-200 rounded-lg shadow-lg p-3 space-y-3 z-30">
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <div className="font-display text-sm font-semibold text-slate-900">
                            {ag.name}
                          </div>
                          <div className="text-xs text-slate-500">{roleLabel}</div>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setSeatPopoverId(null);
                            onEditAgent(ag);
                          }}
                          className="text-xs font-medium text-blue-600 hover:text-blue-700 cursor-pointer"
                        >
                          Edit seat
                        </button>
                      </div>

                      <div className="space-y-2">
                        <div>
                          <label className="block text-[11px] font-medium text-slate-500 mb-1">
                            Provider / Runtime
                          </label>
                          <select
                            value={ag.adapterId}
                            onChange={(e) => void onQuickSwapAdapter(ag.id, e.target.value)}
                            className="w-full px-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-md focus:outline-none focus:border-blue-600"
                          >
                            {adapters.map((item) => (
                              <option key={item.id} value={item.id}>
                                {item.name}
                              </option>
                            ))}
                          </select>
                        </div>

                        <div>
                          <label className="block text-[11px] font-medium text-slate-500 mb-1">
                            Model
                          </label>
                          <select
                            value={ag.model}
                            onChange={(e) => void onQuickSwapModel(ag.id, e.target.value)}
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
                          <label className="block text-[11px] font-medium text-slate-500 mb-1">
                            Model Level / Effort
                          </label>
                          <select
                            value={ag.reasoningLevel ?? 'auto'}
                            onChange={(e) =>
                              void onQuickSwapLevel(ag.id, e.target.value as ReasoningLevel)
                            }
                            className="w-full px-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-md focus:outline-none focus:border-blue-600"
                          >
                            {REASONING_LEVEL_OPTIONS.filter(
                              (opt) => !ad?.supportedLevels || ad.supportedLevels.includes(opt.id)
                            ).map((opt) => (
                              <option key={opt.id} value={opt.id}>
                                {opt.label}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>

                      <div className="pt-2 border-t border-slate-100 flex items-center justify-between gap-2">
                        <button
                          type="button"
                          disabled={isRunning}
                          onClick={async () => {
                            setSeatPopoverId(null);
                            await onPromptAgent({ agentId: ag.id });
                          }}
                          className="flex-1 inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-md cursor-pointer"
                        >
                          <Play className="w-3 h-3" />
                          <span>Prompt Now</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleQueueAddAgent(ag.id)}
                          className="px-2.5 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 hover:bg-slate-50 rounded-md cursor-pointer"
                        >
                          + Queue
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <button
            type="button"
            onClick={() => setContextExpanded((prev) => !prev)}
            className="inline-flex items-center gap-1.5 text-xs text-slate-600 hover:text-slate-900 cursor-pointer whitespace-nowrap shrink-0"
          >
            <FileText className="w-3.5 h-3.5 text-slate-400" />
            <span className="font-medium">Brief & Files</span>
            <span className="font-mono text-[11px] text-slate-400 tabular-nums">
              ({room.attachedWorkspaceFiles.length})
            </span>
            {contextExpanded ? (
              <ChevronUp className="w-3.5 h-3.5 text-slate-400" />
            ) : (
              <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
            )}
          </button>
        </div>

        {contextExpanded && (
          <div className="mt-3 pb-1 space-y-3 border-t border-slate-200 pt-3">
            <div className="flex items-start gap-2">
              <textarea
                value={contextDraft}
                onChange={(e) => setContextDraft(e.target.value)}
                rows={2}
                placeholder="Shared problem brief, constraints, guidelines, or decision criteria visible to all players..."
                className="flex-1 px-3 py-2 text-xs bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600 resize-none"
              />
              <button
                type="button"
                onClick={() => void onUpdateRoom({ sharedContext: contextDraft })}
                className="px-3 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg cursor-pointer whitespace-nowrap"
              >
                Save Brief
              </button>
            </div>
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="text-[11px] font-medium text-slate-500 mr-1">
                Workspace files:
              </span>
              {workspaceFiles.map((f) => {
                const active = room.attachedWorkspaceFiles.includes(f.path);
                return (
                  <button
                    key={f.path}
                    type="button"
                    onClick={() => {
                      const next = active
                        ? room.attachedWorkspaceFiles.filter((p) => p !== f.path)
                        : [...room.attachedWorkspaceFiles, f.path];
                      void onUpdateRoom({ attachedWorkspaceFiles: next });
                    }}
                    className={`px-2 py-0.5 text-[11px] font-mono rounded border transition-colors cursor-pointer ${
                      active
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
      </div>

      {/* Main Scrollable Conversation & Inline Gate Stage */}
      <div className="flex-1 overflow-y-auto px-6 py-5">
        <div className={`${isFocusMode ? 'max-w-4xl' : 'max-w-3xl'} mx-auto`}>
          {room.messages.length === 0 ? (
            <div className="py-12 text-center space-y-3">
              <h2 className="font-display text-lg font-semibold text-slate-900">{room.title}</h2>
              <p className="text-sm text-slate-500 max-w-md mx-auto">
                {room.description ||
                  'Choose who should speak below, post a task brief, or trigger any player to open the conversation.'}
              </p>
              <div className="pt-2 flex items-center justify-center gap-2 flex-wrap">
                {room.agents.map((ag) => (
                  <button
                    key={ag.id}
                    type="button"
                    onClick={() => void onPromptAgent({ agentId: ag.id })}
                    className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md transition-colors cursor-pointer"
                  >
                    Ask {ag.name} ({formatRoleLabel(ag.role, ag.seniority)}) to open
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="divide-y divide-slate-100">
              {room.messages.map((msg) => renderMessageRow(msg))}
            </div>
          )}

          {/* Inline Pending Approval Gates */}
          {pendingApprovals.map((apr) => (
            <div
              key={apr.id}
              className="my-5 p-4 rounded-xl border border-amber-300 bg-amber-50/40 space-y-3"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-start gap-2.5">
                  <ShieldAlert className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                  <div>
                    <div className="text-xs font-semibold text-amber-800">
                      Human Approval Gate · Execution Paused
                    </div>
                    <h3 className="font-display text-sm font-semibold text-slate-900 mt-0.5">
                      {apr.title}
                    </h3>
                    <p className="text-xs text-slate-600 mt-1">{apr.summary}</p>
                  </div>
                </div>
                <span className="text-xs font-mono text-slate-500 whitespace-nowrap">
                  {apr.requestingAgentName}
                </span>
              </div>

              {apr.targetPath && apr.proposedContent && (
                <DiffPreview before={apr.previousContent} after={apr.proposedContent} />
              )}

              <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 pt-1">
                <input
                  type="text"
                  value={approvalNotes[apr.id] ?? ''}
                  onChange={(e) =>
                    setApprovalNotes((prev) => ({ ...prev, [apr.id]: e.target.value }))
                  }
                  placeholder="Optional decision note..."
                  className="flex-1 px-3 py-1.5 text-xs bg-white border border-slate-200 rounded-md focus:outline-none focus:border-blue-600"
                />
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() =>
                      void onResolveApproval(apr.id, 'approved', approvalNotes[apr.id], true)
                    }
                    className="px-3.5 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-md transition-colors cursor-pointer whitespace-nowrap"
                  >
                    {apr.actionType === 'apply_workspace_edit' ? 'Approve & Apply' : 'Approve & Continue'}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void onResolveApproval(
                        apr.id,
                        'revision_requested',
                        approvalNotes[apr.id] || 'Please address conductor feedback.'
                      )
                    }
                    className="px-3 py-1.5 text-xs font-medium text-amber-900 bg-white hover:bg-amber-100 border border-amber-300 rounded-md transition-colors cursor-pointer whitespace-nowrap"
                  >
                    Request Revision
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void onResolveApproval(apr.id, 'rejected', approvalNotes[apr.id])
                    }
                    className="px-3 py-1.5 text-xs font-medium text-red-700 bg-white hover:bg-red-50 border border-red-200 rounded-md transition-colors cursor-pointer whitespace-nowrap"
                  >
                    Reject
                  </button>
                </div>
              </div>
            </div>
          ))}

          {/* Inline Neutral Manual Relay Panel */}
          {room.pendingRelay && (
            <div className="my-5 p-4 rounded-xl border border-blue-200 bg-blue-50/30 space-y-3">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <div className="text-xs font-semibold text-blue-700">
                    Manual Relay · Waiting for {room.pendingRelay.agentName} ({room.pendingRelay.role})
                  </div>
                  <p className="text-xs text-slate-600 mt-1">
                    Adapter: <span className="font-medium text-slate-800">{room.pendingRelay.adapterName}</span>. Copy the context prompt into your own external runtime or paste {room.pendingRelay.agentName}’s reply below.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void onInterrupt()}
                  className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
                  title="Cancel relay turn"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="flex items-center gap-2 flex-wrap">
                <button
                  type="button"
                  onClick={() => void handleCopyRelayPrompt()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-800 bg-white hover:bg-slate-50 border border-slate-300 rounded-md transition-colors cursor-pointer"
                >
                  {copiedRelay ? (
                    <Check className="w-3.5 h-3.5 text-emerald-600" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" />
                  )}
                  <span>{copiedRelay ? 'Context Packet Copied' : 'Copy Context Prompt'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setRelayPacketExpanded((prev) => !prev)}
                  className="text-xs font-medium text-slate-600 hover:text-slate-900 cursor-pointer"
                >
                  {relayPacketExpanded ? 'Hide assembled prompt' : 'Inspect assembled prompt'}
                </button>
              </div>

              {relayPacketExpanded && (
                <pre className="max-h-52 overflow-auto p-3 bg-white border border-slate-200 rounded-lg text-[11px] font-mono text-slate-700 whitespace-pre-wrap">
                  {room.pendingRelay.assembledPrompt}
                </pre>
              )}

              <textarea
                value={relayReply}
                onChange={(e) => setRelayReply(e.target.value)}
                rows={4}
                placeholder={`Paste or type ${room.pendingRelay.agentName}'s response here...`}
                className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
              />

              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={!relayReply.trim() || busyAction}
                  onClick={() => void handleRelaySubmit(false)}
                  className="px-3.5 py-1.5 text-xs font-medium text-slate-800 bg-white hover:bg-slate-50 border border-slate-300 disabled:opacity-50 rounded-md cursor-pointer"
                >
                  Submit Turn
                </button>
                {room.turnQueue.length > 0 && (
                  <button
                    type="button"
                    disabled={!relayReply.trim() || busyAction}
                    onClick={() => void handleRelaySubmit(true)}
                    className="px-3.5 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-md cursor-pointer"
                  >
                    Submit & Continue Queue ({room.turnQueue.length})
                  </button>
                )}
              </div>
            </div>
          )}

          <div ref={feedEndRef} />
        </div>
      </div>

      {/* Unified Conversation Control Deck + Composer */}
      <div className="shrink-0 border-t border-slate-200 bg-white">
        {/* Flow Mode & Pacing Strip */}
        <div className="px-5 py-2 bg-slate-50 border-b border-slate-200">
          <div className={`${isFocusMode ? 'max-w-4xl' : 'max-w-3xl'} mx-auto flex items-center justify-between gap-3 flex-wrap`}>
            <div className="flex items-center gap-1.5 flex-wrap">
              <div className="inline-flex items-center gap-0.5 p-0.5 bg-slate-200/70 rounded-lg">
                {PRIMARY_FLOW_MODES.map((m) => {
                  const active = room.mode === m.id;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => void onUpdateRoom({ mode: m.id })}
                      className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                        active
                          ? 'bg-white text-slate-900 shadow-xs'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      {m.label}
                    </button>
                  );
                })}
              </div>

              <select
                aria-label="More conversation modes"
                value={isExtraMode ? room.mode : ''}
                onChange={(e) => {
                  if (e.target.value) {
                    void onUpdateRoom({ mode: e.target.value as CollaborationMode });
                  }
                }}
                className={`h-7 px-2 text-xs font-medium rounded-md border transition-colors cursor-pointer focus:outline-none focus:border-blue-600 ${
                  isExtraMode
                    ? 'bg-white border-blue-500 text-blue-700'
                    : 'bg-white border-slate-200 text-slate-600 hover:border-slate-300'
                }`}
              >
                <option value="">More modes…</option>
                {EXTRA_FLOW_MODES.map((id) => {
                  const meta = COLLABORATION_MODES.find((c) => c.id === id);
                  return (
                    <option key={id} value={id}>
                      {meta?.label ?? id}
                    </option>
                  );
                })}
              </select>

              {room.mode === 'custom' && workflows.length > 0 && (
                <select
                  aria-label="Custom workflow"
                  value={room.customWorkflowId ?? workflows[0].id}
                  onChange={(e) => void onUpdateRoom({ customWorkflowId: e.target.value })}
                  className="h-7 px-2 text-xs font-medium text-slate-800 bg-white border border-slate-200 rounded-md focus:outline-none focus:border-blue-600 cursor-pointer max-w-[165px] truncate"
                >
                  {workflows.map((wf) => (
                    <option key={wf.id} value={wf.id}>
                      {wf.name}
                    </option>
                  ))}
                </select>
              )}
            </div>

            {/* Pacing Control (Auto vs Step 1-by-1) */}
            {room.mode !== 'manual_conductor' && (
              <div className="inline-flex items-center gap-1.5 text-xs text-slate-600 shrink-0">
                <SlidersHorizontal className="w-3.5 h-3.5 text-slate-400" />
                <div className="inline-flex items-center p-0.5 bg-slate-200/70 rounded-md">
                  <button
                    type="button"
                    onClick={() => setPacing('auto')}
                    className={`px-2 py-0.5 text-[11px] font-medium rounded cursor-pointer whitespace-nowrap ${
                      pacing === 'auto'
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Auto-run
                  </button>
                  <button
                    type="button"
                    onClick={() => setPacing('step')}
                    className={`px-2 py-0.5 text-[11px] font-medium rounded cursor-pointer whitespace-nowrap ${
                      pacing === 'step'
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Step 1-by-1
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Turn Queue Bar (Visible whenever turns are queued) */}
        {room.turnQueue.length > 0 && (
          <div className="px-5 py-2 bg-blue-50/40 border-b border-slate-200">
            <div className={`${isFocusMode ? 'max-w-4xl' : 'max-w-3xl'} mx-auto flex items-center justify-between gap-2 flex-wrap`}>
              <div className="flex items-center gap-1.5 overflow-x-auto min-w-0 flex-1 py-0.5">
                <span className="text-[11px] font-semibold text-blue-800 whitespace-nowrap shrink-0">
                  Up next ({room.turnQueue.length}):
                </span>
                {room.turnQueue.map((item, idx) => (
                  <div
                    key={item.id}
                    className={`inline-flex items-center gap-1 px-2 py-0.5 text-[11px] rounded border shrink-0 ${
                      item.type === 'approval_gate'
                        ? 'bg-amber-50 border-amber-200 text-amber-900'
                        : 'bg-white border-slate-200 text-slate-700'
                    }`}
                  >
                    <span className="font-mono text-slate-400 tabular-nums">{idx + 1}.</span>
                    <span className="max-w-[180px] truncate font-medium">{item.label}</span>
                    <button
                      type="button"
                      disabled={idx === 0}
                      onClick={() => void handleMoveQueueItem(idx, -1)}
                      className="text-slate-400 hover:text-slate-700 disabled:opacity-25 cursor-pointer"
                      title="Move earlier"
                    >
                      <ArrowUp className="w-3 h-3" />
                    </button>
                    <button
                      type="button"
                      disabled={idx === room.turnQueue.length - 1}
                      onClick={() => void handleMoveQueueItem(idx, 1)}
                      className="text-slate-400 hover:text-slate-700 disabled:opacity-25 cursor-pointer"
                      title="Move later"
                    >
                      <ArrowDown className="w-3 h-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleRemoveQueueItem(item.id)}
                      className="text-slate-400 hover:text-red-600 cursor-pointer"
                      title="Remove turn"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                ))}
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  disabled={isRunning}
                  onClick={() => void onConductQueue('step')}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-800 bg-white hover:bg-slate-100 border border-slate-300 disabled:opacity-50 rounded-md cursor-pointer whitespace-nowrap"
                >
                  <SkipForward className="w-3 h-3" />
                  <span>Step Next</span>
                </button>
                <button
                  type="button"
                  disabled={isRunning}
                  onClick={() => void onConductQueue('run')}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-md cursor-pointer whitespace-nowrap"
                >
                  <Play className="w-3 h-3" />
                  <span>Run All</span>
                </button>
                <button
                  type="button"
                  disabled={isRunning}
                  onClick={() => void onConductQueue('clear')}
                  className="p-1 text-slate-400 hover:text-red-600 cursor-pointer"
                  title="Clear queue"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Composer + Interactive Speaker Target Bar */}
        <div className="px-5 py-3 relative">
          {/* @mention autocomplete */}
          {matchingAgents.length > 0 && (
            <div className="absolute left-5 bottom-full mb-1 w-64 bg-white border border-slate-200 rounded-lg shadow-lg py-1 z-30">
              {matchingAgents.map((ag) => (
                <button
                  key={ag.id}
                  type="button"
                  onClick={() => insertMention(ag.name)}
                  className="w-full text-left px-3 py-1.5 text-xs hover:bg-slate-50 flex items-center justify-between gap-2 cursor-pointer"
                >
                  <span className="font-medium text-slate-900">@{ag.name}</span>
                  <span className="text-slate-500 truncate">
                    {formatRoleLabel(ag.role, ag.seniority)}
                  </span>
                </button>
              ))}
            </div>
          )}

          <div className={`${isFocusMode ? 'max-w-4xl' : 'max-w-3xl'} mx-auto space-y-2 relative`}>
            {/* Popover: Ask next player to reply (anchored to full composer width so it never clips) */}
            {askNextOpen && room.agents.length > 0 && room.messages.length > 0 && (() => {
              const fallbackLatest = room.messages[room.messages.length - 1];
              const targetMsg =
                (handoffSourceMsgId &&
                  room.messages.find((m) => m.id === handoffSourceMsgId)) ||
                fallbackLatest;
              const isLatest = targetMsg?.id === fallbackLatest?.id;

              return (
                <div className="absolute left-0 right-0 sm:left-auto sm:right-0 sm:w-80 max-w-full bottom-full mb-2 bg-white border border-slate-200 rounded-lg shadow-lg p-3 space-y-2.5 z-30">
                  <div className="flex items-center justify-between gap-2">
                    <div className="text-[11px] font-medium text-slate-600 truncate">
                      Reply to{' '}
                      <span className="font-semibold text-slate-900">
                        {targetMsg?.senderName ?? 'chat'}
                      </span>
                      {isLatest ? ' (latest)' : ''}
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {!isLatest && (
                        <button
                          type="button"
                          onClick={() => setHandoffSourceMsgId(null)}
                          className="text-[11px] font-medium text-blue-600 hover:text-blue-700 cursor-pointer whitespace-nowrap"
                        >
                          Use latest
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setAskNextOpen(false)}
                        className="p-0.5 text-slate-400 hover:text-slate-700 cursor-pointer"
                        aria-label="Close reply menu"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                  <input
                    type="text"
                    value={handoffNote}
                    onChange={(e) => setHandoffNote(e.target.value)}
                    placeholder="Optional instruction (e.g., Review for edge cases)"
                    className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded-md focus:outline-none focus:border-blue-600"
                  />
                  <div className="divide-y divide-slate-100 max-h-52 overflow-y-auto">
                    {room.agents.map((ag) => (
                      <button
                        key={ag.id}
                        type="button"
                        onClick={async () => {
                          const note = handoffNote.trim();
                          setAskNextOpen(false);
                          setHandoffSourceMsgId(null);
                          setHandoffNote('');
                          await onPromptAgent({
                            agentId: ag.id,
                            handoffFromMessageId: targetMsg?.id,
                            directive:
                              note ||
                              (targetMsg
                                ? `Review, challenge, or build directly upon ${targetMsg.senderName}'s message above from your ${formatRoleLabel(ag.role, ag.seniority)} perspective.`
                                : undefined),
                          });
                        }}
                        className="w-full text-left px-2 py-1.5 text-xs text-slate-700 hover:bg-slate-50 hover:text-slate-900 flex items-center justify-between gap-2 rounded cursor-pointer"
                      >
                        <span className="font-medium truncate">{ag.name}</span>
                        <span className="text-[11px] text-slate-400 truncate">
                          {formatRoleLabel(ag.role, ag.seniority)}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              );
            })()}

            {/* Popover: Queue / Prompt Turn (anchored to full composer width) */}
            {queueMenuOpen && (
              <div className="absolute left-0 right-0 sm:left-auto sm:right-0 sm:w-72 max-w-full bottom-full mb-2 bg-white border border-slate-200 rounded-lg shadow-lg py-1 z-20">
                <div className="px-3 py-1.5 text-[11px] font-medium text-slate-500 border-b border-slate-100 flex items-center justify-between">
                  <span>Prompt immediately or append to queue:</span>
                  <button
                    type="button"
                    onClick={() => setQueueMenuOpen(false)}
                    className="p-0.5 text-slate-400 hover:text-slate-700 cursor-pointer"
                    aria-label="Close queue menu"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
                {room.agents.map((ag) => (
                  <div
                    key={ag.id}
                    className="px-3 py-1.5 text-xs text-slate-700 hover:bg-slate-50 flex items-center justify-between gap-2"
                  >
                    <div className="min-w-0">
                      <div className="font-medium truncate">{ag.name}</div>
                      <div className="text-[10px] text-slate-400 truncate">
                        {formatRoleLabel(ag.role, ag.seniority)}
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        disabled={isRunning}
                        onClick={async () => {
                          setQueueMenuOpen(false);
                          await onPromptAgent({ agentId: ag.id });
                        }}
                        className="px-2 py-0.5 text-[11px] font-medium text-white bg-blue-600 hover:bg-blue-700 rounded cursor-pointer"
                      >
                        Now
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleQueueAddAgent(ag.id)}
                        className="px-2 py-0.5 text-[11px] font-medium text-slate-700 border border-slate-200 hover:bg-white rounded cursor-pointer"
                      >
                        + Queue
                      </button>
                    </div>
                  </div>
                ))}
                <div className="border-t border-slate-100 mt-1 pt-1">
                  <button
                    type="button"
                    onClick={() => void handleQueueAddGate()}
                    className="w-full text-left px-3 py-1.5 text-xs font-medium text-amber-800 hover:bg-amber-50 cursor-pointer"
                  >
                    + Insert Human Approval Checkpoint
                  </button>
                </div>
              </div>
            )}

            {/* Interactive "Send to" target bar + bottom Ask Next Player & Queue controls */}
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="text-[11px] font-medium text-slate-500 mr-0.5">
                  Send to:
                </span>
                <button
                  type="button"
                  onClick={() => setSelectedTargetIds([])}
                  title={
                    room.mode === 'manual_conductor'
                      ? 'Broadcast as shared context visible to everyone in the room (no player replies until you prompt one)'
                      : `Run using the active ${activeModeMeta.label} flow`
                  }
                  className={`px-2 py-0.5 text-xs font-medium rounded-md border transition-colors cursor-pointer whitespace-nowrap ${
                    selectedTargetIds.length === 0
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-white text-slate-600 border-slate-200 hover:border-slate-300'
                  }`}
                >
                  {room.mode === 'manual_conductor'
                    ? 'Everyone (Shared)'
                    : `Flow (${activeModeMeta.shortLabel})`}
                </button>
                {room.agents.map((ag) => {
                  const targeted = selectedTargetIds.includes(ag.id);
                  return (
                    <button
                      key={ag.id}
                      type="button"
                      onClick={() => toggleTargetPlayer(ag.id)}
                      className={`px-2 py-0.5 text-xs font-medium rounded-md border transition-colors cursor-pointer whitespace-nowrap ${
                        targeted
                          ? 'bg-blue-600 text-white border-blue-600'
                          : 'bg-white text-slate-700 border-slate-200 hover:border-blue-300 hover:text-blue-700'
                      }`}
                      title={`Toggle ${ag.name} (${formatRoleLabel(ag.role, ag.seniority)}) as recipient`}
                    >
                      {ag.name}
                      <span
                        className={`ml-1 font-normal ${targeted ? 'text-blue-100' : 'text-slate-400'}`}
                      >
                        {ag.seniority || ag.role}
                      </span>
                    </button>
                  );
                })}
              </div>

              {/* Bottom-bar Ask Next Player + Queue / Prompt Turn controls */}
              <div className="flex items-center gap-1.5 shrink-0">
                {room.agents.length > 0 && room.messages.length > 0 && (
                  <button
                    type="button"
                    disabled={isRunning}
                    onClick={() => {
                      setQueueMenuOpen(false);
                      setAttachMenuOpen(false);
                      setAskNextOpen((p) => !p);
                    }}
                    className={`inline-flex items-center gap-1 px-2.5 py-0.5 text-xs font-medium rounded-md border transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50 ${
                      askNextOpen
                        ? 'bg-blue-50 border-blue-500 text-blue-700'
                        : 'bg-white border-slate-300 text-slate-800 hover:bg-slate-50'
                    }`}
                  >
                    <span>Ask next player to reply</span>
                    <ArrowRight className="w-3 h-3" />
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => {
                    setAskNextOpen(false);
                    setAttachMenuOpen(false);
                    setQueueMenuOpen((p) => !p);
                  }}
                  className="inline-flex items-center gap-1 px-2 py-0.5 text-xs font-medium text-slate-600 hover:text-slate-900 border border-dashed border-slate-300 hover:border-slate-400 rounded-md transition-colors cursor-pointer whitespace-nowrap"
                >
                  <Plus className="w-3 h-3" />
                  <span>Queue</span>
                </button>
              </div>
            </div>

            {/* Hidden inputs for local file and folder import into workspace sandbox */}
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => void handleImportLocalFiles(e.target.files)}
            />
            <input
              ref={folderInputRef}
              type="file"
              multiple
              className="hidden"
              {...({ webkitdirectory: '', directory: '' } as React.InputHTMLAttributes<HTMLInputElement>)}
              onChange={(e) => void handleImportLocalFiles(e.target.files)}
            />

            {/* Popover: Attach files or folder */}
            {attachMenuOpen && (
              <div className="absolute left-0 sm:w-80 max-w-full bottom-full mb-2 bg-white border border-slate-200 rounded-lg shadow-lg p-2 space-y-2 z-30">
                <div className="flex items-center justify-between px-1 pb-1 border-b border-slate-100">
                  <span className="text-[11px] font-medium text-slate-600">
                    Attach files or folder
                  </span>
                  <button
                    type="button"
                    onClick={() => setAttachMenuOpen(false)}
                    className="p-0.5 text-slate-400 hover:text-slate-700 cursor-pointer"
                    aria-label="Close attach menu"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>

                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    type="button"
                    disabled={importingFiles}
                    onClick={() => fileInputRef.current?.click()}
                    className="inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-800 bg-slate-50 hover:bg-slate-100 border border-slate-200 rounded-md cursor-pointer disabled:opacity-50"
                  >
                    <Upload className="w-3.5 h-3.5 text-slate-500" />
                    <span>Add file(s)</span>
                  </button>
                  <button
                    type="button"
                    disabled={importingFiles}
                    onClick={() => folderInputRef.current?.click()}
                    className="inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-800 bg-slate-50 hover:bg-slate-100 border border-slate-200 rounded-md cursor-pointer disabled:opacity-50"
                  >
                    <FolderPlus className="w-3.5 h-3.5 text-slate-500" />
                    <span>Add folder</span>
                  </button>
                </div>

                {workspaceFiles.length > 0 && (
                  <div className="border-t border-slate-100 pt-1.5 space-y-1">
                    <div className="px-1 text-[10px] font-medium uppercase tracking-wide text-slate-400">
                      Workspace sandbox ({workspaceFiles.length})
                    </div>
                    <div className="max-h-40 overflow-y-auto space-y-0.5">
                      {workspaceFiles.map((f) => {
                        const active = room.attachedWorkspaceFiles.includes(f.path);
                        return (
                          <button
                            key={f.path}
                            type="button"
                            onClick={() => void handleToggleAttachedFile(f.path)}
                            className={`w-full text-left px-2 py-1 text-[11px] font-mono rounded flex items-center justify-between gap-2 cursor-pointer ${
                              active
                                ? 'bg-blue-50 text-blue-700'
                                : 'text-slate-600 hover:bg-slate-50'
                            }`}
                          >
                            <span className="truncate">{f.path}</span>
                            {active && <Check className="w-3 h-3 shrink-0 text-blue-600" />}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                <p className="px-1 text-[10px] text-slate-400 leading-snug">
                  Imports text files (max 256 KB each, 40/batch) into the sandbox workspace. Skips binary files, `.git`, and `node_modules`.
                </p>
              </div>
            )}

            {/* Removable attached file chips */}
            {room.attachedWorkspaceFiles.length > 0 && (
              <div className="flex items-center gap-1.5 flex-wrap">
                {room.attachedWorkspaceFiles.map((filePath) => (
                  <span
                    key={filePath}
                    className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-mono bg-blue-50 border border-blue-200 text-blue-800 rounded-md max-w-[220px]"
                  >
                    <FileText className="w-3 h-3 shrink-0 text-blue-500" />
                    <span className="truncate" title={filePath}>
                      {filePath}
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleToggleAttachedFile(filePath)}
                      className="text-blue-400 hover:text-blue-700 cursor-pointer shrink-0"
                      aria-label={`Remove ${filePath}`}
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}

            <textarea
              ref={composerRef}
              value={composerText}
              onChange={(e) => setComposerText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleSend(true);
                }
              }}
              rows={2}
              placeholder={
                effectiveTargetIds.length > 0
                  ? `Give instructions to ${effectiveTargetIds
                      .map((id) => room.agents.find((a) => a.id === id)?.name)
                      .filter(Boolean)
                      .join(', ')}...`
                  : room.mode === 'manual_conductor'
                    ? 'Share a message visible to everyone in this room, click a player above, or use "Ask next player to reply"...'
                    : `Describe the task to run in ${activeModeMeta.label} mode...`
              }
              className="w-full px-3.5 py-2.5 text-sm text-slate-900 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600 resize-none"
            />

            {attachStatus && (
              <div className="px-3 py-1.5 text-xs text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-md flex items-center justify-between gap-2">
                <span>{attachStatus}</span>
                <button
                  type="button"
                  onClick={() => setAttachStatus(null)}
                  className="text-emerald-600 hover:text-emerald-900 cursor-pointer"
                  aria-label="Dismiss attachment status"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {actionError && (
              <div className="px-3 py-2 text-xs text-red-700 bg-red-50 border border-red-200 rounded-md">
                {actionError}
              </div>
            )}

            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0">
                <button
                  type="button"
                  disabled={importingFiles}
                  onClick={() => {
                    setAskNextOpen(false);
                    setQueueMenuOpen(false);
                    setAttachMenuOpen((p) => !p);
                  }}
                  className={`inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-md border transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50 ${
                    attachMenuOpen || room.attachedWorkspaceFiles.length > 0
                      ? 'bg-blue-50 border-blue-300 text-blue-700 hover:bg-blue-100'
                      : 'bg-white border-slate-200 text-slate-700 hover:border-slate-300 hover:bg-slate-50'
                  }`}
                  title="Attach workspace files, upload local files, or import a folder"
                >
                  <Paperclip className="w-3.5 h-3.5" />
                  <span>{importingFiles ? 'Adding…' : 'Attach'}</span>
                  {room.attachedWorkspaceFiles.length > 0 && (
                    <span className="font-mono text-[11px] tabular-nums">
                      ({room.attachedWorkspaceFiles.length})
                    </span>
                  )}
                </button>
                <span className="text-[11px] text-slate-500 truncate hidden sm:inline">
                  {room.mode === 'manual_conductor' && effectiveTargetIds.length === 0
                    ? 'Everyone in this chat sees shared messages as context. Pick a player or "Ask next player to reply" when ready.'
                    : activeModeMeta.description}
                </span>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {room.mode !== 'manual_conductor' && effectiveTargetIds.length === 0 && (
                  <button
                    type="button"
                    disabled={!composerText.trim() || busyAction}
                    onClick={() => void handleSend(false)}
                    className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 disabled:opacity-40 rounded-md transition-colors cursor-pointer whitespace-nowrap"
                  >
                    Queue Only
                  </button>
                )}
                <button
                  type="button"
                  disabled={!composerText.trim() || busyAction}
                  onClick={() => void handleSend(true)}
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-40 rounded-md transition-colors cursor-pointer whitespace-nowrap"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>{sendButtonLabel}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
