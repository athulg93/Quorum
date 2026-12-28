import React, { useEffect, useState } from 'react';
import { Check, FileCode2, Plus, Save, Search, ShieldCheck, Trash2 } from 'lucide-react';
import { api } from '../api/client';
import type { Room, WorkspaceFileEntry } from '../shared/types';

interface WorkspaceViewProps {
  workspaceRoot: string;
  files: WorkspaceFileEntry[];
  activeRoom: Room | null;
  onFilesUpdated: (files: WorkspaceFileEntry[]) => void;
  onToggleAttachToRoom: (filePath: string) => Promise<void>;
}

export function WorkspaceView({
  workspaceRoot,
  files,
  activeRoom,
  onFilesUpdated,
  onToggleAttachToRoom,
}: WorkspaceViewProps) {
  const [search, setSearch] = useState('');
  const [selectedPath, setSelectedPath] = useState<string>(files[0]?.path ?? '');
  const [content, setContent] = useState('');
  const [savedContent, setSavedContent] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedFlag, setSavedFlag] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newFilePath, setNewFilePath] = useState('');
  const [creatingFile, setCreatingFile] = useState(false);

  const filteredFiles = files.filter((f) =>
    f.path.toLowerCase().includes(search.trim().toLowerCase())
  );

  const isDirty = Boolean(selectedPath && content !== savedContent);

  useEffect(() => {
    if (files.length === 0) {
      setSelectedPath('');
      setContent('');
      setSavedContent('');
      return;
    }
    if (!selectedPath || !files.some((file) => file.path === selectedPath)) {
      setSelectedPath(files[0].path);
    }
  }, [files, selectedPath]);

  useEffect(() => {
    if (!selectedPath) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    api
      .getWorkspaceFile(selectedPath)
      .then((res) => {
        if (!cancelled) {
          setContent(res.file.content);
          setSavedContent(res.file.content);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Unable to read file.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedPath]);

  const handleSave = async () => {
    if (!selectedPath) return;
    setSaving(true);
    setError(null);
    try {
      const res = await api.saveWorkspaceFile(selectedPath, content);
      onFilesUpdated(res.files);
      setSavedContent(content);
      setSavedFlag(true);
      setTimeout(() => setSavedFlag(false), 1800);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Unable to save file.');
    } finally {
      setSaving(false);
    }
  };

  const handleCreateFile = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newFilePath.trim();
    if (!trimmed) return;
    setError(null);
    try {
      const res = await api.saveWorkspaceFile(trimmed, `# ${trimmed}\n`);
      onFilesUpdated(res.files);
      setSelectedPath(res.file.path);
      setContent(res.file.content);
      setSavedContent(res.file.content);
      setNewFilePath('');
      setCreatingFile(false);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Invalid file path.');
    }
  };

  const handleDelete = async () => {
    if (!selectedPath) return;
    try {
      const res = await api.deleteWorkspaceFile(selectedPath);
      onFilesUpdated(res.files);
      setSelectedPath(res.files[0]?.path ?? '');
      setContent('');
      setSavedContent('');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Unable to delete file.');
    }
  };

  const isAttached = activeRoom
    ? activeRoom.attachedWorkspaceFiles.includes(selectedPath)
    : false;

  return (
    <div className="flex-1 min-w-0 flex flex-col h-full bg-white overflow-hidden">
      <header className="h-14 shrink-0 px-6 border-b border-slate-200 flex items-center justify-between gap-4">
        <div className="flex items-center gap-2 text-sm min-w-0">
          <span className="text-slate-400">Quorum</span>
          <span className="text-slate-300">/</span>
          <h1 className="font-display font-semibold text-slate-900 whitespace-nowrap">
            Shared Workspace Sandbox
          </h1>
          <span className="hidden md:inline text-slate-300">·</span>
          <span className="hidden md:inline font-mono text-xs text-slate-500 truncate">
            {workspaceRoot}
          </span>
        </div>

        <button
          type="button"
          onClick={() => setCreatingFile((p) => !p)}
          className="h-8 inline-flex items-center gap-1.5 px-3 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0"
        >
          <Plus className="w-3.5 h-3.5" />
          <span>New File</span>
        </button>
      </header>

      {/* Safety boundary notice */}
      <div className="px-6 py-2.5 bg-slate-50 border-b border-slate-200 flex items-center gap-2 text-xs text-slate-600">
        <ShieldCheck className="w-4 h-4 text-emerald-600 shrink-0" />
        <span>
          Confinement active: all agent reads and approval-gated writes resolve strictly inside{' '}
          <code className="font-mono text-slate-800">{workspaceRoot}</code> with path-traversal protection and zero uncontrolled shell execution.
        </span>
      </div>

      <div className="flex-1 min-h-0 flex overflow-hidden">
        {/* File Explorer */}
        <div className="w-72 shrink-0 border-r border-slate-200 bg-slate-50/60 flex flex-col overflow-hidden">
          <div className="p-3 border-b border-slate-200 space-y-2">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Filter workspace files..."
                className="w-full pl-8 pr-2.5 py-1.5 text-xs bg-white border border-slate-200 rounded-md focus:outline-none focus:border-blue-600"
              />
            </div>

            {creatingFile && (
              <form onSubmit={handleCreateFile} className="flex items-center gap-1.5">
                <input
                  type="text"
                  value={newFilePath}
                  onChange={(e) => setNewFilePath(e.target.value)}
                  placeholder="src/service/auth.ts"
                  className="flex-1 min-w-0 px-2 py-1 text-xs font-mono bg-white border border-blue-500 rounded focus:outline-none"
                  autoFocus
                />
                <button
                  type="submit"
                  className="px-2 py-1 text-xs font-medium text-white bg-blue-600 rounded cursor-pointer"
                >
                  Add
                </button>
              </form>
            )}
          </div>

          <div className="flex-1 overflow-y-auto p-2 space-y-0.5">
            {filteredFiles.map((f) => {
              const active = f.path === selectedPath;
              const attached = activeRoom?.attachedWorkspaceFiles.includes(f.path);
              return (
                <button
                  key={f.path}
                  type="button"
                  onClick={() => setSelectedPath(f.path)}
                  className={`w-full text-left px-2.5 py-2 rounded-md transition-colors cursor-pointer flex items-center justify-between gap-2 ${
                    active
                      ? 'bg-white border border-slate-300 text-slate-900'
                      : 'border border-transparent text-slate-700 hover:bg-white/70'
                  }`}
                >
                  <div className="min-w-0 flex items-center gap-2">
                    <FileCode2 className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                    <span className="font-mono text-xs truncate">{f.path}</span>
                  </div>
                  {attached && (
                    <span className="text-[10px] font-medium text-blue-700 shrink-0">Attached</span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {/* File Editor */}
        <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
          {selectedPath ? (
            <>
              <div className="px-5 py-3 border-b border-slate-200 flex items-center justify-between gap-3 bg-white">
                <div className="min-w-0">
                  <div className="font-mono text-sm font-medium text-slate-900 truncate">
                    {selectedPath}
                  </div>
                  {isDirty && <div className="text-[11px] text-amber-700">Unsaved changes</div>}
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {activeRoom && (
                    <button
                      type="button"
                      onClick={() => void onToggleAttachToRoom(selectedPath)}
                      className={`px-3 py-1.5 text-xs font-medium rounded-md border transition-colors cursor-pointer whitespace-nowrap ${
                        isAttached
                          ? 'bg-blue-50 border-blue-600 text-blue-700'
                          : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      {isAttached
                        ? `Attached to ${activeRoom.title}`
                        : `Attach to ${activeRoom.title}`}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void handleDelete()}
                    className="p-1.5 text-slate-400 hover:text-red-600 rounded-md hover:bg-red-50 cursor-pointer"
                    title="Delete file"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void handleSave()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-md cursor-pointer whitespace-nowrap"
                  >
                    {savedFlag ? <Check className="w-3.5 h-3.5" /> : <Save className="w-3.5 h-3.5" />}
                    <span>{savedFlag ? 'Saved' : saving ? 'Saving...' : 'Save File'}</span>
                  </button>
                </div>
              </div>

              {error && (
                <div className="px-5 py-2 bg-red-50 border-b border-red-200 text-xs text-red-700">
                  {error}
                </div>
              )}

              {loading ? (
                <div className="p-6 text-xs text-slate-500">Loading workspace file...</div>
              ) : (
                <textarea
                  value={content}
                  onChange={(e) => setContent(e.target.value)}
                  spellCheck={false}
                  className="flex-1 w-full p-5 font-mono text-[13px] leading-relaxed text-slate-800 bg-white focus:outline-none resize-none"
                />
              )}
            </>
          ) : (
            <div className="flex-1 flex items-center justify-center text-sm text-slate-500">
              Select or create a file in the sandbox workspace.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
