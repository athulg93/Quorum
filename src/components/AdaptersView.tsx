import React, { useState } from 'react';
import { ArrowRight, Check, Laptop, LogIn, LogOut, RefreshCw, ShieldCheck } from 'lucide-react';
import type { ProviderAdapterConfig } from '../shared/types';
import { clientPlatformLabel } from '../shared/clientPlatform';

interface AdaptersViewProps {
  adapters: ProviderAdapterConfig[];
  onUpdateAdapter: (
    adapterId: string,
    patch: Partial<Pick<ProviderAdapterConfig, 'defaultModel' | 'cliCommand' | 'isEnabled'>>
  ) => Promise<void>;
  onCheckHealth: (adapterId: string) => Promise<void>;
  onRefreshModels: (adapterId: string) => Promise<void>;
  onOpenConnectModal: (adapterId: string) => void;
  onDisconnectAdapter: (adapterId: string) => Promise<void>;
}

function isDirectApiAdapter(ad: ProviderAdapterConfig): boolean {
  return (
    ad.runtimeType === 'openai_api' ||
    ad.runtimeType === 'anthropic_api' ||
    ad.runtimeType === 'gemini_sdk'
  );
}

export function AdaptersView({
  adapters,
  onUpdateAdapter,
  onCheckHealth,
  onRefreshModels,
  onOpenConnectModal,
  onDisconnectAdapter,
}: AdaptersViewProps) {
  const [checkingId, setCheckingId] = useState<string | null>(null);
  const [refreshingModelsId, setRefreshingModelsId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string>(adapters[0]?.id ?? '');
  const [actionError, setActionError] = useState<string | null>(null);

  const selected = adapters.find((a) => a.id === selectedId) ?? adapters[0];
  const directApiAdapters = adapters.filter((a) => isDirectApiAdapter(a));
  const localRuntimeAdapters = adapters.filter(
    (a) => a.runtimeType !== 'manual_relay' && !isDirectApiAdapter(a)
  );
  const manualRelay = adapters.find((a) => a.runtimeType === 'manual_relay');
  const firstSetupTarget =
    localRuntimeAdapters.find((a) => a.status !== 'ready') ?? directApiAdapters[0];

  const statusMeta = (status: ProviderAdapterConfig['status']) => {
    switch (status) {
      case 'ready':
        return { label: 'Connected', cls: 'text-emerald-700' };
      case 'relay_ready':
        return { label: 'Relay Connected', cls: 'text-blue-700' };
      case 'unconfigured':
        return { label: 'Not Connected', cls: 'text-amber-700' };
      case 'unreachable':
        return { label: 'Unreachable', cls: 'text-red-700' };
    }
  };

  const renderVendorCard = (ad: ProviderAdapterConfig) => {
    const st = statusMeta(ad.status);
    const isConnected = ad.status === 'ready' || ad.status === 'relay_ready';
    const isApi = isDirectApiAdapter(ad);

    return (
      <div
        key={ad.id}
        className="p-4 rounded-lg border border-slate-200 bg-white flex flex-col justify-between gap-3"
      >
        <div className="space-y-1.5">
          <div className="flex items-start justify-between gap-2">
            <div>
              <h3 className="font-display text-sm font-semibold text-slate-900">{ad.name}</h3>
              <div className="text-[11px] text-slate-500">
                {ad.provider} · {ad.protocol}
              </div>
            </div>
            <span className={`text-[11px] font-semibold whitespace-nowrap ${st.cls}`}>
              {st.label}
            </span>
          </div>

          <p className="text-xs text-slate-600 leading-relaxed line-clamp-2">
            {ad.connectedAccountLabel
              ? `Session: ${ad.connectedAccountLabel}`
              : ad.statusDetail}
          </p>
        </div>

        <div className="pt-2 border-t border-slate-100 flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => onOpenConnectModal(ad.id)}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
              isConnected
                ? 'text-slate-700 bg-slate-100 hover:bg-slate-200'
                : 'text-white bg-blue-600 hover:bg-blue-700'
            }`}
          >
            <LogIn className="w-3.5 h-3.5" />
            <span>
              {isConnected
                ? isApi
                  ? 'Manage API'
                  : 'Manage Sign-In'
                : isApi
                  ? 'Connect API'
                  : 'Select & Sign In'}
            </span>
          </button>

          {isConnected && !isApi && (
            <button
              type="button"
              onClick={() => void runAction(() => onDisconnectAdapter(ad.id), 'Unable to disconnect adapter.')}
              className="inline-flex items-center gap-1 px-2 py-1.5 text-xs text-slate-500 hover:text-red-600 cursor-pointer"
              title="Sign out"
            >
              <LogOut className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>
    );
  };

  const runAction = async (action: () => Promise<void>, fallback: string) => {
    setActionError(null);
    try {
      await action();
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : fallback);
    }
  };

  return (
    <div className="flex-1 min-w-0 flex flex-col h-full bg-white overflow-hidden">
      <header className="h-14 shrink-0 px-6 border-b border-slate-200 flex items-center justify-between gap-4">
        <div className="flex items-center gap-2 text-sm">
          <span className="text-slate-400">Quorum</span>
          <span className="text-slate-300">/</span>
          <h1 className="font-display font-semibold text-slate-900">
            Vendor Accounts & Provider Adapters
          </h1>
        </div>
        <button
          type="button"
          onClick={() => onOpenConnectModal('adapter_openai_api')}
          className="h-8 inline-flex items-center gap-1.5 px-3 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0"
        >
          <LogIn className="w-3.5 h-3.5" />
          <span>Connect Vendor</span>
        </button>
      </header>

      <div className="flex-1 overflow-y-auto p-6">
        <div className="max-w-5xl space-y-7">
          {actionError && (
            <div className="px-3 py-2 text-xs text-red-700 bg-red-50 border border-red-200 rounded-md">
              {actionError}
            </div>
          )}

          <section className="rounded-xl border border-blue-200 bg-blue-50/50 p-5">
            <div className="flex items-start justify-between gap-5 flex-wrap">
              <div className="flex items-start gap-3">
                <Laptop className="w-5 h-5 text-blue-700 shrink-0 mt-0.5" />
                <div className="space-y-2">
                  <div>
                    <h2 className="font-display text-base font-semibold text-slate-900">
                      Start simply, then connect live runtimes when needed
                    </h2>
                    <p className="text-xs text-slate-600 mt-1 leading-relaxed max-w-2xl">
                      Manual Relay works without API keys or local CLIs. Existing {clientPlatformLabel()} CLIs can be detected and connected later without changing your rooms or workflows.
                    </p>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs">
                    <div className="rounded-md bg-white border border-blue-100 px-3 py-2">
                      <div className="font-semibold text-slate-900">1 · Create a player</div>
                      <div className="text-slate-500 mt-0.5">Keep {manualRelay?.name ?? 'Manual Relay'} as the default.</div>
                    </div>
                    <div className="rounded-md bg-white border border-blue-100 px-3 py-2">
                      <div className="font-semibold text-slate-900">2 · Run a room</div>
                      <div className="text-slate-500 mt-0.5">Copy prompts and submit relay responses.</div>
                    </div>
                    <div className="rounded-md bg-white border border-blue-100 px-3 py-2">
                      <div className="font-semibold text-slate-900">3 · Connect live runtimes</div>
                      <div className="text-slate-500 mt-0.5">Install only the vendors you want.</div>
                    </div>
                  </div>
                </div>
              </div>
              {firstSetupTarget && (
                <button
                  type="button"
                  onClick={() => onOpenConnectModal(firstSetupTarget.id)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-md cursor-pointer whitespace-nowrap"
                >
                  <span>View {clientPlatformLabel()} setup</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </section>

          {/* Direct Cloud APIs Section */}
          <section className="space-y-3">
            <div>
              <h2 className="font-display text-base font-semibold text-slate-900">
                Direct Cloud APIs (No Local CLI Required)
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Stream directly from OpenAI, Anthropic, and Google APIs on the server using environment secrets—ideal when you don’t want to install local CLIs.
              </p>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
              {directApiAdapters.map(renderVendorCard)}
            </div>
          </section>

          {/* Local Official Runtimes Section */}
          <section className="space-y-3">
            <div>
              <h2 className="font-display text-base font-semibold text-slate-900">
                Local Official Runtimes (Bring Your Own Subscription / Local Models)
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Use your existing OpenAI, Anthropic, Google, or local Ollama runtimes compliantly via official CLI/ACP sign-in (`codex login`, `claude login`, `agy auth login`) or Manual Relay.
              </p>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3.5">
              {localRuntimeAdapters.map(renderVendorCard)}
            </div>
          </section>

          {/* Compliance principle bar */}
          <div className="p-4 rounded-lg border border-slate-200 bg-slate-50 flex items-start gap-3">
            <ShieldCheck className="w-5 h-5 text-slate-700 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <h2 className="font-display text-sm font-semibold text-slate-900">
                Provider-Independent & ToS-Compliant Runtime Architecture
              </h2>
              <p className="text-xs text-slate-600 leading-relaxed">
                Quorum’s core orchestration engine never imports or favors any AI vendor SDK. Mix and match direct server-side APIs, local BYO-subscription runtimes, Ollama models, and neutral Manual Relay seats inside the same room without changing workflow or orchestration logic.
              </p>
            </div>
          </div>

          {/* High-density capability matrix table */}
          <div className="border border-slate-200 rounded-lg overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-500">
                    <th className="py-2.5 px-4">Adapter</th>
                    <th className="py-2.5 px-3">Official Runtime</th>
                    <th className="py-2.5 px-3">Interface</th>
                    <th className="py-2.5 px-3">Status</th>
                    <th className="py-2.5 px-3 text-center">Stream</th>
                    <th className="py-2.5 px-3 text-center">Local</th>
                    <th className="py-2.5 px-3 text-center">Auth Mode</th>
                    <th className="py-2.5 px-4 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-xs">
                  {adapters.map((ad) => {
                    const st = statusMeta(ad.status);
                    const isSelected = selected?.id === ad.id;
                    return (
                      <tr
                        key={ad.id}
                        onClick={() => setSelectedId(ad.id)}
                        className={`cursor-pointer transition-colors ${
                          isSelected ? 'bg-blue-50/40' : 'hover:bg-slate-50'
                        }`}
                      >
                        <td className="py-3 px-4">
                          <div className="font-display font-semibold text-slate-900">{ad.name}</div>
                          <div className="text-[11px] text-slate-500">{ad.provider}</div>
                        </td>
                        <td className="py-3 px-3 text-slate-700">{ad.officialRuntime}</td>
                        <td className="py-3 px-3 font-mono text-[11px] text-slate-600">
                          {ad.protocol}
                        </td>
                        <td className={`py-3 px-3 font-medium whitespace-nowrap ${st.cls}`}>
                          {st.label}
                        </td>
                        <td className="py-3 px-3 text-center text-slate-600">
                          {ad.capabilities.streaming ? 'Yes' : 'No'}
                        </td>
                        <td className="py-3 px-3 text-center text-slate-600">
                          {ad.capabilities.localExecution ? 'Yes' : 'No'}
                        </td>
                        <td className="py-3 px-3 text-center text-slate-600 whitespace-nowrap">
                          {ad.capabilities.byoSubscription ? 'BYO Sub / Local' : 'Server API Key'}
                        </td>
                        <td className="py-3 px-4 text-right">
                          <button
                            type="button"
                            disabled={checkingId === ad.id}
                            onClick={async (e) => {
                              e.stopPropagation();
                              setCheckingId(ad.id);
                              try {
                                await runAction(() => onCheckHealth(ad.id), 'Unable to check adapter health.');
                              } finally {
                                setCheckingId(null);
                              }
                            }}
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 bg-white hover:bg-slate-100 border border-slate-200 rounded transition-colors cursor-pointer whitespace-nowrap"
                          >
                            <RefreshCw
                              className={`w-3 h-3 ${checkingId === ad.id ? 'animate-spin' : ''}`}
                            />
                            <span>Test</span>
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* Selected Adapter Inspector */}
          {selected && (
            <div className="border border-slate-200 rounded-lg p-5 space-y-4 bg-white">
              <div className="flex items-start justify-between gap-4 flex-wrap">
                <div>
                  <h3 className="font-display text-base font-semibold text-slate-900">
                    {selected.name}
                  </h3>
                  <p className="text-xs text-slate-600 mt-1 max-w-2xl leading-relaxed">
                    {selected.description}
                  </p>
                </div>
                <span className={`text-xs font-semibold ${statusMeta(selected.status).cls}`}>
                  {statusMeta(selected.status).label}
                </span>
              </div>

              <div className="text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-md px-3.5 py-2.5">
                <span className="font-medium text-slate-800">Runtime status: </span>
                {selected.statusDetail}
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-xs font-medium text-slate-700">
                      Default Model / Profile ({selected.availableModels.length} available)
                    </label>
                    <button
                      type="button"
                      disabled={refreshingModelsId === selected.id}
                      onClick={async () => {
                        setRefreshingModelsId(selected.id);
                        try {
                          await runAction(() => onRefreshModels(selected.id), 'Unable to refresh models.');
                        } finally {
                          setRefreshingModelsId(null);
                        }
                      }}
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-600 hover:text-blue-700 disabled:opacity-50 cursor-pointer"
                    >
                      <RefreshCw
                        className={`w-3 h-3 ${refreshingModelsId === selected.id ? 'animate-spin' : ''}`}
                      />
                      <span>Refresh Models</span>
                    </button>
                  </div>
                  <select
                    value={selected.defaultModel}
                    onChange={(e) =>
                      void runAction(
                        () => onUpdateAdapter(selected.id, { defaultModel: e.target.value }),
                        'Unable to update adapter model.'
                      )
                    }
                    className="w-full px-3 py-2 text-xs font-mono bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
                  >
                    {selected.availableModels.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                </div>

                {selected.cliCommand !== undefined && (
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Official CLI / ACP Invocation Spec
                    </label>
                    <input
                      type="text"
                      value={selected.cliCommand}
                      onChange={(e) =>
                        void runAction(
                          () => onUpdateAdapter(selected.id, { cliCommand: e.target.value }),
                          'Unable to update adapter command.'
                        )
                      }
                      className="w-full px-3 py-2 text-xs font-mono bg-white border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
                    />
                  </div>
                )}

                {selected.envVarName && (
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Server Environment Variable
                    </label>
                    <div className="px-3 py-2 text-xs font-mono bg-slate-50 border border-slate-200 rounded-md text-slate-700">
                      {selected.envVarName} (managed via Connect API / local .env)
                    </div>
                  </div>
                )}
              </div>

              <div className="pt-3 border-t border-slate-100 flex items-center justify-between gap-4 flex-wrap text-xs text-slate-500">
                <div className="flex items-center gap-2">
                  <Check className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                  <span>{selected.complianceNotes}</span>
                </div>
                <span className="font-mono text-[11px] text-slate-400">
                  runtimeType: {selected.runtimeType}
                </span>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
