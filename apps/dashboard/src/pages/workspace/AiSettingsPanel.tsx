import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Activity, AlertTriangle, CheckCircle2, Cpu, RefreshCw, ShieldCheck } from 'lucide-react';
import { useWorkspace } from '../../contexts/WorkspaceContext';

export function AiSettingsPanel({ mode }: { mode: 'settings' | 'usage' }) {
  const { t } = useTranslation();
  const {
    availability,
    providerHealth,
    models,
    settings,
    usage,
    saveSettings,
    refreshWorkspace,
  } = useWorkspace();

  const [defaultModel, setDefaultModel] = useState(settings?.defaultModel ?? models[0]?.id ?? '');
  const [dailyCap, setDailyCap] = useState(settings?.dailyLocalNeuronCap ?? 8500);
  const [maxOut, setMaxOut] = useState(settings?.maxOutputTokens ?? 1024);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setFeedback(null);
    try {
      await saveSettings({
        defaultModel,
        dailyLocalNeuronCap: Number(dailyCap),
        maxOutputTokens: Number(maxOut),
        providerPolicy: 'free_only',
      });
      setFeedback({ type: 'ok', text: t('workspace.settings.saved', 'AI settings saved.') });
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : t('workspace.settings.saveFailed', 'Failed to save settings.'),
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="w-full max-w-[740px] mx-auto space-y-5">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold text-[var(--ws-ink)]">
            {mode === 'usage'
              ? t('workspace.usage.title', 'AI Usage & Free-First Limits')
              : t('workspace.settings.title', 'AI Settings')}
          </h1>
          <p className="text-sm text-[var(--ws-muted)] mt-1">
            {t(
              'workspace.settings.subtitle',
              'Cloudflare Workers AI via independent AI Services (Owner-only Chitchat Pilot).'
            )}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void refreshWorkspace()}
          className="inline-flex items-center gap-2 px-3 py-2 rounded-lg border border-[var(--ws-line)] bg-[var(--ws-surface)] hover:bg-[var(--ws-hover)] text-sm text-[var(--ws-ink)]"
        >
          <RefreshCw className="w-4 h-4" />
          <span>{t('workspace.refresh', 'Refresh')}</span>
        </button>
      </div>

      {/* Truthful Readiness Card */}
      <div className="rounded-xl border border-[var(--ws-line)] bg-[var(--ws-surface)] p-4 space-y-3">
        <div className="flex items-center gap-2 font-medium text-[var(--ws-ink)]">
          <Cpu className="w-4 h-4 text-[var(--ws-brand)]" />
          <span>{t('workspace.settings.providerStatus', 'Provider & Binding Readiness')}</span>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-sm">
          <div className="p-3 rounded-lg bg-[var(--ws-hover)]">
            <div className="text-xs text-[var(--ws-muted)]">{t('workspace.settings.availability', 'Availability')}</div>
            <div className="font-medium mt-0.5 text-[var(--ws-ink)]">{availability}</div>
          </div>
          <div className="p-3 rounded-lg bg-[var(--ws-hover)]">
            <div className="text-xs text-[var(--ws-muted)]">{t('workspace.settings.nativeBinding', 'Native AI Binding')}</div>
            <div className="font-medium mt-0.5 text-[var(--ws-ink)]">
              {providerHealth?.bindingAvailable
                ? t('workspace.settings.bindingPresent', 'Provisioned (env.AI)')
                : t('workspace.settings.bindingMissing', 'Unavailable')}
            </div>
          </div>
          <div className="p-3 rounded-lg bg-[var(--ws-hover)]">
            <div className="text-xs text-[var(--ws-muted)]">{t('workspace.settings.liveProbe', 'Model Readiness')}</div>
            <div className="font-medium mt-0.5 text-[var(--ws-ink)]">
              {providerHealth?.verifiedModelReadiness === 'verified'
                ? t('workspace.settings.verified', 'Verified')
                : t('workspace.settings.unverifiedNoProbe', 'Unverified (no live probe)')}
            </div>
          </div>
        </div>
      </div>

      {/* Usage Card */}
      {usage && (
        <div className="rounded-xl border border-[var(--ws-line)] bg-[var(--ws-surface)] p-4 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 font-medium text-[var(--ws-ink)]">
              <Activity className="w-4 h-4 text-[var(--ws-brand)]" />
              <span>{t('workspace.usage.dailySummary', 'Daily Local Usage (UTC)')} · {usage.utcDate}</span>
            </div>
            <span className="text-xs px-2.5 py-0.5 rounded-full bg-[var(--ws-hover)] text-[var(--ws-brand)] font-medium">
              {usage.policy}
            </span>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm">
            <div className="p-3 rounded-lg bg-[var(--ws-hover)]">
              <div className="text-xs text-[var(--ws-muted)]">{t('workspace.usage.neuronsUsed', 'Est. Neurons Used')}</div>
              <div className="font-semibold text-base text-[var(--ws-ink)]">
                {usage.localEstimatedNeuronsUsed} / {usage.dailyLocalNeuronCap}
              </div>
            </div>
            <div className="p-3 rounded-lg bg-[var(--ws-hover)]">
              <div className="text-xs text-[var(--ws-muted)]">{t('workspace.usage.reportedTokens', 'Reported Tokens')}</div>
              <div className="font-semibold text-base text-[var(--ws-ink)]">
                {usage.reportedInputTokens + usage.reportedOutputTokens}
              </div>
            </div>
            <div className="p-3 rounded-lg bg-[var(--ws-hover)]">
              <div className="text-xs text-[var(--ws-muted)]">{t('workspace.usage.estimatedTokens', 'Estimated Tokens')}</div>
              <div className="font-semibold text-base text-[var(--ws-ink)]">
                {usage.estimatedInputTokens + usage.estimatedOutputTokens}
              </div>
            </div>
            <div className="p-3 rounded-lg bg-[var(--ws-hover)]">
              <div className="text-xs text-[var(--ws-muted)]">{t('workspace.usage.requests', 'Requests')}</div>
              <div className="font-semibold text-base text-[var(--ws-ink)]">{usage.requestCount}</div>
            </div>
          </div>

          <div className="flex items-start gap-2 text-xs text-[var(--ws-muted)] bg-[var(--ws-hover)] p-3 rounded-lg">
            <AlertTriangle className="w-4 h-4 flex-none text-amber-500 mt-0.5" />
            <span>{usage.disclaimer}</span>
          </div>
        </div>
      )}

      {/* Settings Form */}
      {mode === 'settings' && settings && (
        <form
          onSubmit={handleSave}
          className="rounded-xl border border-[var(--ws-line)] bg-[var(--ws-surface)] p-4 space-y-4"
        >
          <div className="flex items-center gap-2 font-medium text-[var(--ws-ink)]">
            <ShieldCheck className="w-4 h-4 text-[var(--ws-brand)]" />
            <span>{t('workspace.settings.configHeading', 'Model & Free-First Budget Policy')}</span>
          </div>

          <div className="space-y-3">
            <label className="block text-sm">
              <span className="text-[var(--ws-muted)]">{t('workspace.settings.defaultModel', 'Default Model')}</span>
              <select
                value={defaultModel}
                onChange={(e) => setDefaultModel(e.target.value)}
                className="mt-1 w-full rounded-lg border border-[var(--ws-line)] bg-[var(--ws-bg)] px-3 py-2 text-[var(--ws-ink)]"
              >
                {models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.displayName} ({m.id})
                  </option>
                ))}
              </select>
            </label>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="block text-sm">
                <span className="text-[var(--ws-muted)]">
                  {t('workspace.settings.dailyCap', 'Local Daily Neuron Cap (100–10,000)')}
                </span>
                <input
                  type="number"
                  min={100}
                  max={10000}
                  value={dailyCap}
                  onChange={(e) => setDailyCap(Number(e.target.value))}
                  className="mt-1 w-full rounded-lg border border-[var(--ws-line)] bg-[var(--ws-bg)] px-3 py-2 text-[var(--ws-ink)]"
                />
              </label>

              <label className="block text-sm">
                <span className="text-[var(--ws-muted)]">
                  {t('workspace.settings.maxOutput', 'Max Output Tokens (64–4,096)')}
                </span>
                <input
                  type="number"
                  min={64}
                  max={4096}
                  value={maxOut}
                  onChange={(e) => setMaxOut(Number(e.target.value))}
                  className="mt-1 w-full rounded-lg border border-[var(--ws-line)] bg-[var(--ws-bg)] px-3 py-2 text-[var(--ws-ink)]"
                />
              </label>
            </div>
          </div>

          {feedback && (
            <div
              className={`flex items-center gap-2 text-sm px-3 py-2 rounded-lg ${
                feedback.type === 'ok'
                  ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300'
                  : 'bg-red-50 text-red-700 dark:bg-red-950/50 dark:text-red-300'
              }`}
            >
              {feedback.type === 'ok' ? <CheckCircle2 className="w-4 h-4" /> : <AlertTriangle className="w-4 h-4" />}
              <span>{feedback.text}</span>
            </div>
          )}

          <div className="flex items-center justify-between pt-1">
            <span className="text-xs text-[var(--ws-muted)]">
              {t('workspace.settings.freeOnlyLock', 'Policy locked to Free-first (free_only). No automatic paid fallback.')}
            </span>
            <button
              type="submit"
              disabled={saving}
              className="px-4 py-2 rounded-lg bg-[#126cc4] hover:bg-[#0f5ca8] text-white text-sm font-medium disabled:opacity-50"
            >
              {saving ? t('common.saving', 'Saving…') : t('common.save', 'Save')}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
