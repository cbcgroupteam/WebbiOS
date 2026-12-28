import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { RefreshCw } from 'lucide-react';
import { Button, Input, Select, useToast, UI_ICON_STROKE } from '@webbios/ui';
import { useWorkspace } from '../../contexts/WorkspaceContext';
import {
  SettingsEmptyState,
  SettingsErrorState,
  SettingsHeader,
  SettingsLoadingState,
  SettingsNoPermissionState,
  SettingsRow,
  SettingsUnsavedBar,
} from './SettingsRow';

interface AiSettingsSectionProps {
  onDirtyChange: (dirty: boolean) => void;
  highlightedRow?: string | null;
}

export function AiSettingsSection({ onDirtyChange, highlightedRow }: AiSettingsSectionProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { showToast } = useToast();
  const {
    availability,
    availabilityError,
    providerHealth,
    models,
    settings,
    saveSettings,
    refreshWorkspace,
  } = useWorkspace();

  const [defaultModel, setDefaultModel] = useState(settings?.defaultModel ?? models[0]?.id ?? '');
  const [dailyCap, setDailyCap] = useState(String(settings?.dailyLocalNeuronCap ?? 8500));
  const [maxOut, setMaxOut] = useState(String(settings?.maxOutputTokens ?? 1024));
  const [saving, setSaving] = useState(false);
  const [savingModel, setSavingModel] = useState(false);
  const [errors, setErrors] = useState<{ dailyCap?: string; maxOut?: string }>({});

  useEffect(() => {
    if (settings) {
      setDefaultModel(settings.defaultModel);
      setDailyCap(String(settings.dailyLocalNeuronCap));
      setMaxOut(String(settings.maxOutputTokens));
      setErrors({});
    }
  }, [settings?.defaultModel, settings?.dailyLocalNeuronCap, settings?.maxOutputTokens]);

  const isDirty = Boolean(
    settings &&
      (dailyCap !== String(settings.dailyLocalNeuronCap) ||
        maxOut !== String(settings.maxOutputTokens))
  );

  useEffect(() => {
    onDirtyChange(isDirty);
    return () => onDirtyChange(false);
  }, [isDirty, onDirtyChange]);

  const handleModelChange = async (nextModel: string) => {
    if (!settings) return;
    setDefaultModel(nextModel);
    setSavingModel(true);
    try {
      await saveSettings({
        defaultModel: nextModel,
        dailyLocalNeuronCap: settings.dailyLocalNeuronCap,
        maxOutputTokens: settings.maxOutputTokens,
        providerPolicy: 'free_only',
      });
      showToast('success', t('workspace.settings.saved', 'AI settings saved'));
    } catch (err: unknown) {
      setDefaultModel(settings.defaultModel);
      showToast(
        'error',
        err instanceof Error ? err.message : t('workspace.settings.saveFailed', 'Could not save AI settings')
      );
    } finally {
      setSavingModel(false);
    }
  };

  const handleDiscard = () => {
    if (!settings) return;
    setDailyCap(String(settings.dailyLocalNeuronCap));
    setMaxOut(String(settings.maxOutputTokens));
    setErrors({});
  };

  const handleSaveNumbers = async () => {
    if (!settings) return;
    const capNum = Number(dailyCap);
    const outNum = Number(maxOut);
    const nextErrs: { dailyCap?: string; maxOut?: string } = {};
    if (!Number.isFinite(capNum) || capNum < 100 || capNum > 10000) {
      nextErrs.dailyCap = t('settingsModal.ai.dailyCapError', 'Enter a value between 100 and 10,000.');
    }
    if (!Number.isFinite(outNum) || outNum < 64 || outNum > 4096) {
      nextErrs.maxOut = t('settingsModal.ai.maxOutError', 'Enter a value between 64 and 4,096.');
    }
    if (Object.keys(nextErrs).length > 0) {
      setErrors(nextErrs);
      return;
    }

    setSaving(true);
    try {
      await saveSettings({
        defaultModel: defaultModel || settings.defaultModel,
        dailyLocalNeuronCap: Math.round(capNum),
        maxOutputTokens: Math.round(outNum),
        providerPolicy: 'free_only',
      });
      showToast('success', t('workspace.settings.saved', 'AI settings saved'));
    } catch (err: unknown) {
      showToast(
        'error',
        err instanceof Error ? err.message : t('workspace.settings.saveFailed', 'Could not save AI settings')
      );
    } finally {
      setSaving(false);
    }
  };

  if (availability === 'loading') {
    return <SettingsLoadingState />;
  }

  if (availability === 'owner_only_denied') {
    return (
      <SettingsNoPermissionState
        title={t('workspace.states.ownerOnlyTitle', 'Owner-only AI access')}
        message={t(
          'workspace.states.ownerOnlyBody',
          'AI configuration is restricted to instance Owners.'
        )}
      />
    );
  }

  if (availability === 'provider_outage') {
    return (
      <SettingsErrorState
        title={t('workspace.states.outageTitle', 'AI Services temporarily unreachable')}
        message={
          availabilityError ||
          t('workspace.states.outageBody', 'Unable to reach AI Services. Direct operations remain unaffected.')
        }
        onRetry={() => void refreshWorkspace()}
      />
    );
  }

  if (
    availability === 'not_installed' ||
    availability === 'disabled_or_unavailable' ||
    availability === 'binding_unavailable' ||
    !settings
  ) {
    return (
      <div>
        <SettingsHeader
          title={t('settingsModal.sections.ai', 'AI settings')}
          description={t(
            'settingsModal.ai.description',
            'Core workflows continue working even when AI Services is unavailable.'
          )}
        />
        <SettingsEmptyState
          title={
            availability === 'not_installed'
              ? t('workspace.states.notInstalledTitle', 'AI Services is not installed')
              : availability === 'binding_unavailable'
                ? t('workspace.states.bindingMissingTitle', 'Native Cloudflare Workers AI binding unavailable')
                : t('workspace.states.disabledTitle', 'AI Services is disabled or unavailable')
          }
          message={
            availabilityError ||
            t(
              'workspace.states.notInstalledBody',
              'Install or enable AI Services from App Store to configure AI models and limits.'
            )
          }
          action={
            <Button variant="secondary" onClick={() => navigate('/apps/store')}>
              {t('workspace.states.openAppStore', 'Open App Store')}
            </Button>
          }
        />
      </div>
    );
  }

  const modelOptions = models.map((m) => ({
    value: m.id,
    label: m.displayName,
    description: m.id,
  }));

  return (
    <div>
      <SettingsHeader
        title={t('settingsModal.sections.ai', 'AI settings')}
        description={t(
          'settingsModal.ai.description',
          'Cloudflare Workers AI model and free-first budget limits.'
        )}
        action={
          <Button variant="secondary" onClick={() => void refreshWorkspace()}>
            <RefreshCw className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
            <span>{t('workspace.refresh', 'Refresh')}</span>
          </Button>
        }
      />

      <SettingsRow
        title={t('workspace.settings.defaultModel', 'Default model')}
        description={t('settingsModal.ai.defaultModelDesc', 'Applied to new conversations.')}
        highlighted={highlightedRow === 'defaultModel'}
        wide
        control={
          <Select
            aria-label={t('workspace.settings.defaultModel', 'Default model')}
            disabled={savingModel || modelOptions.length === 0}
            value={defaultModel}
            options={modelOptions}
            onValueChange={(val) => void handleModelChange(val)}
          />
        }
      />

      <SettingsRow
        title={t('workspace.settings.dailyCap', 'Local daily Neuron cap')}
        description={t('settingsModal.ai.dailyCapDesc', 'Between 100 and 10,000 Neurons per UTC day.')}
        highlighted={highlightedRow === 'dailyCap'}
        wide
        control={
          <Input
            type="number"
            min={100}
            max={10000}
            aria-label={t('workspace.settings.dailyCap', 'Local daily Neuron cap')}
            value={dailyCap}
            error={errors.dailyCap}
            onChange={(e) => {
              setDailyCap(e.target.value);
              if (errors.dailyCap) setErrors((p) => ({ ...p, dailyCap: undefined }));
            }}
          />
        }
      />

      <SettingsRow
        title={t('workspace.settings.maxOutput', 'Max output tokens')}
        description={t('settingsModal.ai.maxOutDesc', 'Between 64 and 4,096 tokens per reply.')}
        highlighted={highlightedRow === 'maxOut'}
        wide
        control={
          <Input
            type="number"
            min={64}
            max={4096}
            aria-label={t('workspace.settings.maxOutput', 'Max output tokens')}
            value={maxOut}
            error={errors.maxOut}
            onChange={(e) => {
              setMaxOut(e.target.value);
              if (errors.maxOut) setErrors((p) => ({ ...p, maxOut: undefined }));
            }}
          />
        }
      />

      <SettingsRow
        title={t('workspace.settings.providerPolicy', 'Provider policy')}
        description={t(
          'workspace.settings.freeOnlyLock',
          'Policy locked to Free-first. No automatic paid fallback.'
        )}
        highlighted={highlightedRow === 'providerPolicy'}
        control={
          <span className="text-[14px] text-[var(--ws-muted)]">
            {t('settingsModal.ai.policyFreeOnly', 'Cloudflare Workers AI · Free-first')}
          </span>
        }
      />

      <SettingsRow
        title={t('workspace.settings.nativeBinding', 'Native AI binding')}
        control={
          <span className="text-[14px] text-[var(--ws-muted)]">
            {providerHealth?.bindingAvailable
              ? t('workspace.settings.bindingPresent', 'Provisioned (env.AI)')
              : t('workspace.settings.bindingMissing', 'Unavailable')}
          </span>
        }
      />

      <SettingsRow
        title={t('workspace.settings.liveProbe', 'Model readiness')}
        control={
          <span className="text-[14px] text-[var(--ws-muted)]">
            {providerHealth?.verifiedModelReadiness === 'verified'
              ? t('workspace.settings.verified', 'Verified')
              : t('workspace.settings.unverifiedNoProbe', 'Unverified (no live probe)')}
          </span>
        }
      />

      <SettingsUnsavedBar
        dirty={isDirty}
        saving={saving}
        onDiscard={handleDiscard}
        onSave={() => void handleSaveNumbers()}
      />
    </div>
  );
}
