import React, { useState } from 'react';
import { ArrowDown, ArrowUp, Check, Plus, ShieldCheck, Trash2 } from 'lucide-react';
import {
  BUILT_IN_ROLES,
  type Room,
  type WorkflowDefinition,
  type WorkflowStep,
} from '../shared/types';

interface WorkflowsViewProps {
  workflows: WorkflowDefinition[];
  rooms: Room[];
  activeRoomId: string | null;
  customRoles: string[];
  onCreateWorkflow: (payload: Omit<WorkflowDefinition, 'id' | 'createdAt'>) => Promise<WorkflowDefinition>;
  onUpdateWorkflow: (id: string, patch: Partial<WorkflowDefinition>) => Promise<void>;
  onDeleteWorkflow: (id: string) => Promise<void>;
  onAttachWorkflowToRoom: (roomId: string, workflowId: string) => Promise<void>;
}

export function WorkflowsView({
  workflows,
  rooms,
  activeRoomId,
  customRoles,
  onCreateWorkflow,
  onUpdateWorkflow,
  onDeleteWorkflow,
  onAttachWorkflowToRoom,
}: WorkflowsViewProps) {
  const [selectedId, setSelectedId] = useState<string>(workflows[0]?.id ?? '');
  const [creating, setCreating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [attachedNotice, setAttachedNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const selected = workflows.find((w) => w.id === selectedId) ?? workflows[0] ?? null;

  const [nameDraft, setNameDraft] = useState(selected?.name ?? '');
  const [descDraft, setDescDraft] = useState(selected?.description ?? '');
  const [stepsDraft, setStepsDraft] = useState<WorkflowStep[]>(selected?.steps ?? []);

  const selectWorkflow = (wf: WorkflowDefinition) => {
    setCreating(false);
    setSelectedId(wf.id);
    setNameDraft(wf.name);
    setDescDraft(wf.description);
    setStepsDraft(wf.steps);
  };

  const startNewWorkflow = () => {
    setCreating(true);
    setNameDraft('Custom Review Pipeline');
    setDescDraft('Deterministic multi-player workflow steps with explicit human approval checkpoints.');
    setStepsDraft([
      {
        id: `step_${Math.random().toString(36).slice(2, 8)}`,
        label: 'Initial Proposal / Draft',
        targetRole: 'Strategist',
        executionType: 'sequential',
        directive: 'Outline the core approach, trade-offs, and open questions.',
        requireHumanApproval: false,
      },
      {
        id: `step_${Math.random().toString(36).slice(2, 8)}`,
        label: 'Critical Review & Gate',
        targetRole: 'Critic',
        executionType: 'sequential',
        directive: 'Challenge assumptions and identify risks before human sign-off.',
        requireHumanApproval: true,
        stoppingCondition: 'Human approves before continuing',
      },
    ]);
  };

  const allRoles = ['All Agents', ...BUILT_IN_ROLES, ...customRoles];

  const handleAddStep = () => {
    setStepsDraft((prev) => [
      ...prev,
      {
        id: `step_${Math.random().toString(36).slice(2, 8)}`,
        label: `Step ${prev.length + 1}`,
        targetRole: 'Researcher',
        executionType: 'sequential',
        directive: '',
        requireHumanApproval: false,
      },
    ]);
  };

  const handleMoveStep = (idx: number, delta: -1 | 1) => {
    const target = idx + delta;
    if (target < 0 || target >= stepsDraft.length) return;
    const copy = [...stepsDraft];
    const [moved] = copy.splice(idx, 1);
    copy.splice(target, 0, moved);
    setStepsDraft(copy);
  };

  const handleSave = async () => {
    if (!nameDraft.trim()) return;
    setSaving(true);
    setActionError(null);
    try {
      if (creating || !selected) {
        const created = await onCreateWorkflow({
          name: nameDraft.trim(),
          description: descDraft.trim(),
          steps: stepsDraft,
        });
        setCreating(false);
        setSelectedId(created.id);
      } else {
        await onUpdateWorkflow(selected.id, {
          name: nameDraft.trim(),
          description: descDraft.trim(),
          steps: stepsDraft,
        });
      }
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : 'Unable to save workflow.');
    } finally {
      setSaving(false);
    }
  };

  const activeRoom = rooms.find((r) => r.id === activeRoomId) ?? rooms[0];

  return (
    <div className="flex-1 min-w-0 flex flex-col h-full bg-white overflow-hidden">
      <header className="h-14 shrink-0 px-6 border-b border-slate-200 flex items-center justify-between gap-4">
        <div className="flex items-center gap-2 text-sm">
          <span className="text-slate-400">Quorum</span>
          <span className="text-slate-300">/</span>
          <h1 className="font-display font-semibold text-slate-900">Deterministic Workflows</h1>
        </div>
        <button
          type="button"
          onClick={startNewWorkflow}
          className="h-8 inline-flex items-center gap-1.5 px-3 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0"
        >
          <Plus className="w-3.5 h-3.5" />
          <span>New Workflow</span>
        </button>
      </header>

      <div className="flex-1 min-h-0 flex overflow-hidden">
        {/* Left workflow list */}
        <div className="w-72 shrink-0 border-r border-slate-200 bg-slate-50/70 overflow-y-auto p-3 space-y-1.5">
          <div className="px-2 py-1 text-xs font-medium text-slate-500">Saved Pipelines</div>
          {workflows.map((wf) => {
            const active = !creating && selected?.id === wf.id;
            return (
              <button
                key={wf.id}
                type="button"
                onClick={() => selectWorkflow(wf)}
                className={`w-full text-left px-3 py-2.5 rounded-lg border transition-colors cursor-pointer ${
                  active
                    ? 'bg-white border-slate-300 text-slate-900'
                    : 'bg-transparent border-transparent text-slate-700 hover:bg-white/70'
                }`}
              >
                <div className="font-display text-sm font-semibold truncate">{wf.name}</div>
                <div className="mt-1 text-xs text-slate-500 flex items-center gap-1.5 tabular-nums">
                  <span>{wf.steps.length} steps</span>
                  <span aria-hidden="true">·</span>
                  <span>{wf.isBuiltIn ? 'Built-in' : 'Custom'}</span>
                </div>
              </button>
            );
          })}
        </div>

        {/* Right step editor */}
        <div className="flex-1 overflow-y-auto p-6">
          <div className="max-w-3xl space-y-6">
            {actionError && (
              <div className="px-3 py-2 text-xs text-red-700 bg-red-50 border border-red-200 rounded-md">
                {actionError}
              </div>
            )}
            <div className="flex items-start justify-between gap-4 flex-wrap">
              <div>
                <h2 className="font-display text-lg font-semibold text-slate-900">
                  {creating ? 'New Deterministic Workflow' : selected?.name ?? 'Workflow Editor'}
                </h2>
                <p className="text-xs text-slate-500 mt-1">
                  Workflows run purely on rule-based role ordering and human checkpoints—zero hidden vendor routing.
                </p>
              </div>
              <div className="flex items-center gap-2">
                {!creating && selected && activeRoom && (
                  <button
                    type="button"
                    onClick={async () => {
                      try {
                        await onAttachWorkflowToRoom(activeRoom.id, selected.id);
                        setAttachedNotice(`Attached to ${activeRoom.title}`);
                        setTimeout(() => setAttachedNotice(null), 2500);
                        setActionError(null);
                      } catch (err: unknown) {
                        setActionError(err instanceof Error ? err.message : 'Unable to attach workflow.');
                      }
                    }}
                    className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md transition-colors cursor-pointer whitespace-nowrap"
                  >
                    {attachedNotice ?? `Use in "${activeRoom.title}"`}
                  </button>
                )}
                {!creating && selected && !selected.isBuiltIn && (
                  <button
                    type="button"
                    onClick={async () => {
                      try {
                        await onDeleteWorkflow(selected.id);
                        const next = workflows.find((w) => w.id !== selected.id);
                        if (next) selectWorkflow(next);
                        setActionError(null);
                      } catch (err: unknown) {
                        setActionError(err instanceof Error ? err.message : 'Unable to delete workflow.');
                      }
                    }}
                    className="p-1.5 text-slate-400 hover:text-red-600 rounded-md hover:bg-red-50 cursor-pointer"
                    title="Delete workflow"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                )}
                <button
                  type="button"
                  disabled={saving || !nameDraft.trim()}
                  onClick={() => void handleSave()}
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-md cursor-pointer whitespace-nowrap"
                >
                  <Check className="w-3.5 h-3.5" />
                  <span>{saving ? 'Saving...' : 'Save Workflow'}</span>
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Workflow Name</label>
                <input
                  type="text"
                  value={nameDraft}
                  onChange={(e) => setNameDraft(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Description</label>
                <textarea
                  value={descDraft}
                  onChange={(e) => setDescDraft(e.target.value)}
                  rows={2}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600 resize-none"
                />
              </div>
            </div>

            <div className="space-y-3 pt-2 border-t border-slate-200">
              <div className="flex items-center justify-between">
                <h3 className="font-display text-sm font-semibold text-slate-900 tabular-nums">
                  Pipeline Steps ({stepsDraft.length})
                </h3>
                <button
                  type="button"
                  onClick={handleAddStep}
                  className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-300 hover:bg-slate-50 rounded-md cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Add Step</span>
                </button>
              </div>

              {stepsDraft.map((step, idx) => (
                <div
                  key={step.id}
                  className="p-4 rounded-lg border border-slate-200 bg-slate-50/50 space-y-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-xs font-semibold text-slate-500 tabular-nums">
                      0{idx + 1}.
                    </span>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        disabled={idx === 0}
                        onClick={() => handleMoveStep(idx, -1)}
                        className="p-1 text-slate-500 hover:text-slate-900 disabled:opacity-30 cursor-pointer"
                      >
                        <ArrowUp className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={idx === stepsDraft.length - 1}
                        onClick={() => handleMoveStep(idx, 1)}
                        className="p-1 text-slate-500 hover:text-slate-900 disabled:opacity-30 cursor-pointer"
                      >
                        <ArrowDown className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setStepsDraft((prev) => prev.filter((_, i) => i !== idx))}
                        className="p-1 text-slate-400 hover:text-red-600 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                    <input
                      type="text"
                      value={step.label}
                      onChange={(e) =>
                        setStepsDraft((prev) =>
                          prev.map((s, i) => (i === idx ? { ...s, label: e.target.value } : s))
                        )
                      }
                      placeholder="Step title"
                      className="px-2.5 py-1.5 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
                    />
                    <div>
                      <input
                        type="text"
                        list={`wf-role-suggestions-${step.id}`}
                        value={step.targetRole}
                        onChange={(e) =>
                          setStepsDraft((prev) =>
                            prev.map((s, i) => (i === idx ? { ...s, targetRole: e.target.value } : s))
                          )
                        }
                        placeholder="Target role (any title or All Agents)"
                        className="w-full px-2.5 py-1.5 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
                      />
                      <datalist id={`wf-role-suggestions-${step.id}`}>
                        {allRoles.map((r) => (
                          <option key={r} value={r} />
                        ))}
                      </datalist>
                    </div>
                    <select
                      value={step.executionType}
                      onChange={(e) =>
                        setStepsDraft((prev) =>
                          prev.map((s, i) =>
                            i === idx
                              ? { ...s, executionType: e.target.value as 'sequential' | 'parallel' }
                              : s
                          )
                        )
                      }
                      className="px-2.5 py-1.5 text-sm bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
                    >
                      <option value="sequential">Sequential</option>
                      <option value="parallel">Parallel</option>
                    </select>
                  </div>

                  <textarea
                    value={step.directive}
                    onChange={(e) =>
                      setStepsDraft((prev) =>
                        prev.map((s, i) => (i === idx ? { ...s, directive: e.target.value } : s))
                      )
                    }
                    rows={2}
                    placeholder="Step directive given to the target role..."
                    className="w-full px-2.5 py-1.5 text-xs bg-white border border-slate-200 rounded-md focus:outline-none focus:border-blue-600 resize-none"
                  />

                  <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={step.requireHumanApproval}
                      onChange={(e) =>
                        setStepsDraft((prev) =>
                          prev.map((s, i) =>
                            i === idx ? { ...s, requireHumanApproval: e.target.checked } : s
                          )
                        )
                      }
                      className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                    />
                    <ShieldCheck className="w-3.5 h-3.5 text-amber-600" />
                    <span>Pause with a Human Approval Gate after this step</span>
                  </label>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
