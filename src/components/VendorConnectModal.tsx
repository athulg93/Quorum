import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  Copy,
  ExternalLink,
  Laptop,
  LogIn,
  LogOut,
  Server,
  ShieldCheck,
  Terminal,
  X,
} from 'lucide-react';
import type { ProviderAdapterConfig, Room } from '../shared/types';
import {
  clientPlatformLabel,
  detectClientPlatform,
  type ClientPlatform,
} from '../shared/clientPlatform';

interface VendorConnectModalProps {
  isOpen: boolean;
  initialAdapterId?: string | null;
  adapters: ProviderAdapterConfig[];
  activeRoom: Room | null;
  onClose: () => void;
  onConnect: (
    adapterId: string,
    mode: 'native_runtime' | 'relay_session' | 'server_env',
    accountLabel?: string
  ) => Promise<{
    binaryDetected?: boolean;
    resolvedPath?: string;
    authStatus?: { checked: boolean; authenticated: boolean; detail?: string };
  }>;
  onLaunchLogin: (adapterId: string) => Promise<{ command: string }>;
  onSaveSecret: (key: string, value: string) => Promise<void>;
  onDisconnect: (adapterId: string) => Promise<void>;
  onAssignToAgent: (agentId: string, adapterId: string) => Promise<void>;
}

function isDirectApiAdapter(ad: ProviderAdapterConfig): boolean {
  return (
    ad.runtimeType === 'openai_api' ||
    ad.runtimeType === 'anthropic_api' ||
    ad.runtimeType === 'gemini_sdk'
  );
}

function getInstallCommand(adapter: ProviderAdapterConfig, platform: ClientPlatform): string | null {
  switch (adapter.runtimeType) {
    case 'codex_acp':
      return 'npm install -g @openai/codex';
    case 'claude_code_headless':
      return platform === 'windows'
        ? 'winget install Anthropic.ClaudeCode'
        : 'curl -fsSL https://claude.ai/install.sh | bash';
    case 'antigravity_sdk':
      return platform === 'windows'
        ? 'irm https://antigravity.google/cli/install.ps1 | iex'
        : 'curl -fsSL https://antigravity.google/cli/install.sh | bash';
    case 'ollama_http':
      return platform === 'windows'
        ? null
        : platform === 'macos'
          ? 'brew install --cask ollama'
          : 'curl -fsSL https://ollama.com/install.sh | sh';
    default:
      return null;
  }
}

export function VendorConnectModal({
  isOpen,
  initialAdapterId,
  adapters,
  activeRoom,
  onClose,
  onConnect,
  onLaunchLogin,
  onSaveSecret,
  onDisconnect,
  onAssignToAgent,
}: VendorConnectModalProps) {
  const selectableVendors = adapters.filter((a) => a.runtimeType !== 'manual_relay');
  const localRuntimes = selectableVendors.filter((a) => !isDirectApiAdapter(a));
  const cloudApis = selectableVendors.filter((a) => isDirectApiAdapter(a));

  const [selectedId, setSelectedId] = useState<string>(
    initialAdapterId && selectableVendors.some((a) => a.id === initialAdapterId)
      ? initialAdapterId
      : selectableVendors[0]?.id ?? ''
  );
  const [accountLabel, setAccountLabel] = useState('');
  const [secretInput, setSecretInput] = useState('');
  const [copiedCommand, setCopiedCommand] = useState<string | null>(null);
  const copyResetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [busyMode, setBusyMode] = useState<'native' | 'relay' | 'login' | 'secret' | 'disconnect' | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [assignedAgentId, setAssignedAgentId] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen && initialAdapterId && selectableVendors.some((a) => a.id === initialAdapterId)) {
      setSelectedId(initialAdapterId);
      setFeedback(null);
    }
  }, [isOpen, initialAdapterId]);

  useEffect(() => {
    return () => {
      if (copyResetTimer.current) clearTimeout(copyResetTimer.current);
    };
  }, []);

  const selected =
    selectableVendors.find((a) => a.id === selectedId) ?? selectableVendors[0] ?? null;

  const clientPlatform = detectClientPlatform();
  const installCommand = selected ? getInstallCommand(selected, clientPlatform) : null;
  const officialDocsUrl = selected?.officialDocsUrl?.match(/^https?:\/\//i)
    ? selected.officialDocsUrl
    : null;

  useEffect(() => {
    if (selected) {
      setAccountLabel(selected.connectedAccountLabel ?? '');
      setSecretInput('');
      setFeedback(null);
    }
  }, [selected?.id]);

  if (!isOpen || !selected) return null;

  const isConnected = selected.status === 'ready' || selected.status === 'relay_ready';
  const isApiMode = isDirectApiAdapter(selected);

  const handleCopyCommand = async (command: string) => {
    try {
      await navigator.clipboard.writeText(command);
      setCopiedCommand(command);
      if (copyResetTimer.current) clearTimeout(copyResetTimer.current);
      copyResetTimer.current = setTimeout(() => {
        setCopiedCommand((current) => (current === command ? null : current));
        copyResetTimer.current = null;
      }, 1600);
    } catch {
      setFeedback('Clipboard access is unavailable. Select and copy the command manually.');
    }
  };

  const handleConnect = async (mode: 'native_runtime' | 'relay_session' | 'server_env') => {
    setBusyMode(mode === 'native_runtime' ? 'native' : 'relay');
    setFeedback(null);
    try {
      const res = await onConnect(selected.id, mode, accountLabel.trim() || undefined);
      if (mode === 'server_env') {
        setFeedback(
          `Checked server environment for ${selected.envVarName ?? 'API key'}.`
        );
      } else if (mode === 'native_runtime' && !res.binaryDetected && selected.localBinaryName) {
        setFeedback(
          `The "${selected.localBinaryName}" CLI wasn't detected, so Quorum activated a compliant Relay Session for ${selected.name}. Install and run "${selected.loginCommand}" locally, or choose a Direct Cloud API adapter instead.`
        );
      } else if (mode === 'native_runtime' && res.authStatus?.checked && !res.authStatus.authenticated) {
        setFeedback(
          `Found ${selected.name} at ${res.resolvedPath ?? 'PATH'}, but you are not signed in yet. Click "Launch Terminal Sign-In" (or run "${selected.loginCommand}"), then click Detect & Connect again.`
        );
      } else if (mode === 'native_runtime' && res.resolvedPath) {
        setFeedback(
          `Connected ${selected.name} natively (${res.resolvedPath}${
            res.authStatus?.detail ? ` · ${res.authStatus.detail}` : ''
          }).`
        );
      } else {
        setFeedback(`Connected ${selected.name} session.`);
      }
    } catch (err: unknown) {
      setFeedback(err instanceof Error ? err.message : `Unable to connect ${selected.name}.`);
    } finally {
      setBusyMode(null);
    }
  };

  const handleSaveSecret = async (clear = false) => {
    if (!selected.envVarName) return;
    const val = clear ? '' : secretInput.trim();
    if (!clear && !val) return;
    setBusyMode('secret');
    setFeedback(null);
    try {
      await onSaveSecret(selected.envVarName, val);
      setSecretInput('');
      setFeedback(
        clear
          ? `Cleared ${selected.envVarName} from local .env and live server memory.`
          : `Saved ${selected.envVarName} to local .env and activated server-side streaming.`
      );
    } catch (err: unknown) {
      setFeedback(err instanceof Error ? err.message : `Failed to update ${selected.envVarName}.`);
    } finally {
      setBusyMode(null);
    }
  };

  const handleLaunchLogin = async () => {
    setBusyMode('login');
    setFeedback(null);
    try {
      const res = await onLaunchLogin(selected.id);
      setFeedback(
        `Opened a terminal window running "${res.command}". Complete sign-in there, then click "Detect & Connect ${selected.name}".`
      );
    } catch (err: unknown) {
      setFeedback(err instanceof Error ? err.message : 'Unable to launch terminal sign-in.');
    } finally {
      setBusyMode(null);
    }
  };

  const handleDisconnect = async () => {
    setBusyMode('disconnect');
    setFeedback(null);
    try {
      await onDisconnect(selected.id);
      setAccountLabel('');
      setFeedback(`Signed out and disconnected ${selected.name}.`);
    } finally {
      setBusyMode(null);
    }
  };

  const statusLabel = (ad: ProviderAdapterConfig) => {
    if (ad.status === 'ready') return { text: 'Connected', cls: 'text-emerald-700' };
    if (ad.status === 'relay_ready') return { text: 'Relay Active', cls: 'text-blue-700' };
    if (ad.status === 'unreachable') return { text: 'Unreachable', cls: 'text-red-700' };
    return { text: isDirectApiAdapter(ad) ? 'Key Needed' : 'Not Connected', cls: 'text-slate-500' };
  };

  const renderVendorItem = (ad: ProviderAdapterConfig) => {
    const st = statusLabel(ad);
    const active = ad.id === selected.id;
    return (
      <button
        key={ad.id}
        type="button"
        onClick={() => setSelectedId(ad.id)}
        className={`w-full text-left px-3 py-2 rounded-lg border transition-colors cursor-pointer ${
          active
            ? 'bg-white border-blue-600 text-slate-900'
            : 'bg-transparent border-transparent text-slate-700 hover:bg-white/70'
        }`}
      >
        <div className="font-display text-[13px] font-semibold truncate">{ad.name}</div>
        <div className="mt-0.5 text-[11px] flex items-center gap-1.5">
          <span className="text-slate-500 truncate">{ad.provider}</span>
          <span className="text-slate-300" aria-hidden="true">
            ·
          </span>
          <span className={`font-medium whitespace-nowrap ${st.cls}`}>{st.text}</span>
        </div>
      </button>
    );
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/35 p-4">
      <div className="w-full max-w-3xl max-h-[88vh] flex flex-col bg-white border border-slate-200 rounded-xl shadow-xl overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200">
          <div>
            <h2 className="font-display text-lg font-semibold text-slate-900">
              Connect Online Vendors & Runtimes
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Choose between BYO-subscription local official runtimes or direct server-side cloud APIs (no local CLI needed).
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 text-slate-500 hover:text-slate-900 rounded-lg hover:bg-slate-100 cursor-pointer"
            aria-label="Close vendor sign-in modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Two-column body */}
        <div className="flex-1 min-h-0 flex overflow-hidden">
          {/* Left Vendor Selector grouped by connection type */}
          <div className="w-64 shrink-0 border-r border-slate-200 bg-slate-50 overflow-y-auto p-3 space-y-4">
            <div className="space-y-1">
              <div className="px-2 py-1 text-[11px] font-semibold text-slate-500">
                Direct Cloud APIs (No CLI)
              </div>
              {cloudApis.map(renderVendorItem)}
            </div>

            <div className="space-y-1 pt-2 border-t border-slate-200">
              <div className="px-2 py-1 text-[11px] font-semibold text-slate-500">
                Local Official Runtimes (BYO Sub)
              </div>
              {localRuntimes.map(renderVendorItem)}
            </div>
          </div>

          {/* Right Sign-In / Connection Flow */}
          <div className="flex-1 overflow-y-auto p-6 space-y-5">
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <h3 className="font-display text-base font-semibold text-slate-900">
                    {selected.name}
                  </h3>
                  <span className="text-xs text-slate-500">
                    · {selected.officialRuntime} · {selected.protocol}
                  </span>
                </div>
                <p className="text-xs text-slate-600 mt-1.5 leading-relaxed">
                  {selected.description}
                </p>
              </div>
              {officialDocsUrl && (
                <a
                  href={officialDocsUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-xs font-medium text-blue-600 hover:text-blue-700 whitespace-nowrap shrink-0"
                >
                  <span>Official Docs</span>
                  <ExternalLink className="w-3 h-3" />
                </a>
              )}
            </div>

            {/* Active Session Banner if connected */}
            {isConnected && (
              <div className="p-3.5 rounded-lg border border-emerald-200 bg-emerald-50/50 flex items-center justify-between gap-3 flex-wrap">
                <div>
                  <div className="text-xs font-semibold text-emerald-800">
                    {selected.status === 'ready'
                      ? isApiMode
                        ? 'Direct Server API Connected'
                        : 'Active Local Runtime Session'
                      : 'Active Compliant Relay Session'}
                  </div>
                  <div className="text-xs text-slate-700 mt-0.5">
                    {selected.connectedAccountLabel || selected.name}
                    {selected.authMode ? ` · ${selected.authMode.replace('_', ' ')}` : ''}
                  </div>
                </div>
                {!isApiMode && (
                  <button
                    type="button"
                    disabled={busyMode !== null}
                    onClick={() => void handleDisconnect()}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-red-700 bg-white hover:bg-red-50 border border-red-200 rounded-md transition-colors cursor-pointer whitespace-nowrap"
                  >
                    <LogOut className="w-3.5 h-3.5" />
                    <span>{busyMode === 'disconnect' ? 'Signing out...' : 'Sign Out'}</span>
                  </button>
                )}
              </div>
            )}

            {/* Compliance explanation */}
            <div className="p-3.5 rounded-lg border border-slate-200 bg-slate-50 flex items-start gap-2.5 text-xs text-slate-600">
              <ShieldCheck className="w-4 h-4 text-slate-700 shrink-0 mt-0.5" />
              <div className="space-y-1">
                <span className="font-medium text-slate-800">
                  {isApiMode
                    ? 'Server-side API key isolation — works without local CLIs'
                    : 'Native vendor authentication — zero credential scraping'}
                </span>
                <p className="leading-relaxed">
                  {selected.complianceNotes}
                </p>
              </div>
            </div>

            {!isApiMode && (
              <div className="p-4 rounded-lg border border-blue-200 bg-blue-50/40 space-y-3">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <Laptop className="w-4 h-4 text-blue-700" />
                    <h3 className="font-display text-sm font-semibold text-slate-900">
                      {clientPlatformLabel(clientPlatform)} onboarding checklist
                    </h3>
                  </div>
                  <span className="text-[11px] text-slate-500">Install only what you use</span>
                </div>
                <ol className="space-y-2.5 text-xs text-slate-700">
                  <li className="flex gap-2">
                    <span className="mt-0.5 h-5 w-5 shrink-0 rounded-full bg-white border border-blue-200 text-blue-700 inline-flex items-center justify-center font-semibold">1</span>
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="font-medium text-slate-900">Install {selected.localBinaryName ?? 'the local runtime'}</div>
                      {installCommand ? (
                        <div className="flex items-center justify-between gap-2 px-3 py-2 bg-white border border-blue-100 rounded-md font-mono text-[11px] text-slate-800">
                          <code className="truncate">{installCommand}</code>
                          <button
                            type="button"
                            onClick={() => void handleCopyCommand(installCommand)}
                            className="inline-flex items-center gap-1 font-sans font-medium text-slate-600 hover:text-slate-900 cursor-pointer shrink-0"
                          >
                            {copiedCommand === installCommand ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                            <span>{copiedCommand === installCommand ? 'Copied' : 'Copy'}</span>
                          </button>
                        </div>
                      ) : officialDocsUrl ? (
                        <a
                          href={officialDocsUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-blue-700 hover:text-blue-800 font-medium"
                        >
                          Open the official download page <ExternalLink className="w-3 h-3" />
                        </a>
                      ) : (
                        <span className="text-slate-500">Install from the provider’s official documentation.</span>
                      )}
                    </div>
                  </li>
                  <li className="flex gap-2">
                    <span className="mt-0.5 h-5 w-5 shrink-0 rounded-full bg-white border border-blue-200 text-blue-700 inline-flex items-center justify-center font-semibold">2</span>
                    <div>
                      <div className="font-medium text-slate-900">Sign in or start the local service</div>
                      <div className="text-slate-600">Use the provider command below, or continue with Manual Relay without signing in.</div>
                    </div>
                  </li>
                  <li className="flex gap-2">
                    <span className="mt-0.5 h-5 w-5 shrink-0 rounded-full bg-white border border-blue-200 text-blue-700 inline-flex items-center justify-center font-semibold">3</span>
                    <div>
                      <div className="font-medium text-slate-900">Detect again</div>
                      <div className="text-slate-600">Quorum checks the current PATH and reports the resolved local runtime.</div>
                    </div>
                  </li>
                </ol>
                <div className="pt-2 border-t border-blue-100 text-[11px] text-slate-600">
                  No API key or local CLI is required to use Quorum through <span className="font-medium text-slate-800">Manual Relay</span>.
                </div>
              </div>
            )}

            {/* Sign-in / Session Controls */}
            {isApiMode ? (
              <div className="p-4 rounded-lg border border-slate-200 bg-white space-y-3">
                <div className="flex items-center gap-2 text-sm font-display font-semibold text-slate-900">
                  <Server className="w-4 h-4 text-slate-500" />
                  <span>Server Environment Configuration</span>
                </div>
                <p className="text-xs text-slate-600 leading-relaxed">
                  This adapter streams directly from the official {selected.provider} API on the server—no local CLI installation needed. Save{' '}
                  <code className="font-mono text-slate-800 bg-slate-100 px-1.5 py-0.5 rounded">
                    {selected.envVarName}
                  </code>{' '}
                  below (stored in your local <code className="font-mono">.env</code> file, never in browser storage) or verify an existing environment variable.
                </p>
                <div className="text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-md px-3 py-2">
                  <span className="font-medium text-slate-800">Current status: </span>
                  {selected.statusDetail}
                </div>
                {selected.envVarName && (
                  <div className="flex items-center gap-2">
                    <input
                      type="password"
                      value={secretInput}
                      onChange={(e) => setSecretInput(e.target.value)}
                      placeholder={`Paste ${selected.envVarName} to save to .env`}
                      className="flex-1 min-w-0 px-3 py-2 text-xs font-mono border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
                    />
                    <button
                      type="button"
                      disabled={busyMode !== null || !secretInput.trim()}
                      onClick={() => void handleSaveSecret(false)}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-md cursor-pointer whitespace-nowrap"
                    >
                      <span>{busyMode === 'secret' ? 'Saving...' : 'Save to .env'}</span>
                    </button>
                    {isConnected && (
                      <button
                        type="button"
                        disabled={busyMode !== null}
                        onClick={() => void handleSaveSecret(true)}
                        className="inline-flex items-center gap-1 px-3 py-2 text-xs font-medium text-red-700 bg-white hover:bg-red-50 border border-red-200 disabled:opacity-50 rounded-md cursor-pointer whitespace-nowrap"
                      >
                        <span>Clear</span>
                      </button>
                    )}
                  </div>
                )}
                <button
                  type="button"
                  disabled={busyMode !== null}
                  onClick={() => void handleConnect('server_env')}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 disabled:opacity-50 rounded-md cursor-pointer"
                >
                  <LogIn className="w-3.5 h-3.5" />
                  <span>
                    {busyMode === 'relay'
                      ? 'Checking server secret...'
                      : `Re-verify ${selected.envVarName}`}
                  </span>
                </button>
              </div>
            ) : (
              <div className="space-y-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Session Display Label (optional)
                  </label>
                  <input
                    type="text"
                    value={accountLabel}
                    onChange={(e) => setAccountLabel(e.target.value)}
                    placeholder={`e.g., Personal ${selected.name} Subscription`}
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:border-blue-600"
                  />
                </div>

                {/* Method 1: Official Local CLI Sign-In */}
                {selected.runtimeType === 'ollama_http' && (
                  <div className="p-4 rounded-lg border border-slate-200 bg-white space-y-2.5">
                    <div className="text-xs font-semibold text-slate-800">
                      Local Ollama Endpoint (<code className="font-mono">OLLAMA_BASE_URL</code>)
                    </div>
                    <div className="flex items-center gap-2">
                      <input
                        type="url"
                        value={secretInput}
                        onChange={(e) => setSecretInput(e.target.value)}
                        placeholder={selected.endpointUrl || 'http://127.0.0.1:11434'}
                        className="flex-1 min-w-0 px-3 py-2 text-xs font-mono border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
                      />
                      <button
                        type="button"
                        disabled={busyMode !== null || !secretInput.trim()}
                        onClick={() => void handleSaveSecret(false)}
                        className="px-3.5 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-md cursor-pointer whitespace-nowrap"
                      >
                        {busyMode === 'secret' ? 'Saving...' : 'Save URL'}
                      </button>
                    </div>
                  </div>
                )}

                <div className="p-4 rounded-lg border border-slate-200 bg-white space-y-3">
                  <div className="flex items-center gap-2 text-sm font-display font-semibold text-slate-900">
                    <Terminal className="w-4 h-4 text-slate-500" />
                    <span>Official Local Runtime Sign-In (BYO Subscription)</span>
                  </div>
                  <p className="text-xs text-slate-600 leading-relaxed">
                    Run the vendor’s official login command in your local terminal so the runtime opens its own browser login and manages your subscription session natively:
                  </p>
                  {selected.loginCommand && (
                    <div className="flex items-center justify-between gap-2 px-3 py-2 bg-slate-50 border border-slate-200 rounded-md font-mono text-xs text-slate-800">
                      <code className="truncate">{selected.loginCommand}</code>
                      <button
                        type="button"
                        onClick={() => void handleCopyCommand(selected.loginCommand!)}
                        className="inline-flex items-center gap-1 text-xs font-sans font-medium text-slate-600 hover:text-slate-900 cursor-pointer shrink-0"
                      >
                        {copiedCommand === selected.loginCommand ? (
                          <Check className="w-3.5 h-3.5 text-emerald-600" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                        <span>{copiedCommand === selected.loginCommand ? 'Copied' : 'Copy'}</span>
                      </button>
                    </div>
                  )}
                  <div className="flex items-center gap-2 flex-wrap pt-1">
                    <button
                      type="button"
                      disabled={busyMode !== null}
                      onClick={() => void handleConnect('native_runtime')}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-md transition-colors cursor-pointer whitespace-nowrap"
                    >
                      <LogIn className="w-3.5 h-3.5" />
                      <span>
                        {busyMode === 'native'
                          ? 'Checking local runtime...'
                          : `Detect & Connect ${selected.name}`}
                      </span>
                    </button>
                    {selected.runtimeType !== 'ollama_http' && selected.loginCommand && (
                      <button
                        type="button"
                        disabled={busyMode !== null}
                        onClick={() => void handleLaunchLogin()}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 disabled:opacity-50 rounded-md transition-colors cursor-pointer whitespace-nowrap"
                      >
                        <Terminal className="w-3.5 h-3.5" />
                        <span>
                          {busyMode === 'login' ? 'Opening terminal...' : 'Launch Terminal Sign-In'}
                        </span>
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busyMode !== null}
                      onClick={() => void handleConnect('relay_session')}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 disabled:opacity-50 rounded-md transition-colors cursor-pointer whitespace-nowrap"
                    >
                      <span>
                        {busyMode === 'relay'
                          ? 'Activating...'
                          : 'Use via Manual Relay Now'}
                      </span>
                    </button>
                  </div>
                </div>
              </div>
            )}

            {feedback && (
              <div className="p-3 rounded-lg border border-blue-200 bg-blue-50/50 text-xs text-slate-700 leading-relaxed">
                {feedback}
              </div>
            )}

            {/* Quick Assign to Active Room Agents */}
            {activeRoom && activeRoom.agents.length > 0 && (
              <div className="pt-3 border-t border-slate-200 space-y-2">
                <div className="text-xs font-semibold text-slate-800">
                  Assign {selected.name} to a seat in “{activeRoom.title}”
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  {activeRoom.agents.map((ag) => {
                    const alreadyBound = ag.adapterId === selected.id;
                    const justAssigned = assignedAgentId === ag.id;
                    return (
                      <button
                        key={ag.id}
                        type="button"
                        onClick={async () => {
                          await onAssignToAgent(ag.id, selected.id);
                          setAssignedAgentId(ag.id);
                          setTimeout(() => setAssignedAgentId(null), 1600);
                        }}
                        className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border transition-colors cursor-pointer ${
                          alreadyBound
                            ? 'bg-blue-50 border-blue-600 text-blue-700'
                            : 'bg-white border-slate-200 text-slate-700 hover:border-slate-300'
                        }`}
                      >
                        {(alreadyBound || justAssigned) && (
                          <Check className="w-3 h-3 text-blue-600" />
                        )}
                        <span>
                          {ag.name} ({ag.role})
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
