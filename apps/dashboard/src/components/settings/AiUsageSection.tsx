import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { RefreshCw } from 'lucide-react';
import { Button, UI_ICON_STROKE } from '@webbios/ui';
import { useWorkspace } from '../../contexts/WorkspaceContext';
import {
  SettingsEmptyState,
  SettingsErrorState,
  SettingsHeader,
  SettingsLoadingState,
  SettingsNoPermissionState,
  SettingsRow,
} from './SettingsRow';

interface AiUsageSectionProps {
  highlightedRow?: string | null;
}

export function AiUsageSection({ highlightedRow }: AiUsageSectionProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { availability, availabilityError, usage, refreshWorkspace } = useWorkspace();

  if (availability === 'loading') {
    return <SettingsLoadingState />;
  }

  if (availability === 'owner_only_denied') {
    return (
      <SettingsNoPermissionState
        title={t('workspace.states.ownerOnlyTitle', 'Owner-only AI access')}
        message={t(
          'workspace.states.ownerOnlyBody',
          'AI usage details are restricted to instance Owners.'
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

  if (!usage) {
    return (
      <div>
        <SettingsHeader
          title={t('settingsModal.sections.aiUsage', 'AI usage')}
          description={t('settingsModal.aiUsage.description', 'Daily local usage against your free-tier cap.')}
        />
        <SettingsEmptyState
          title={t('settingsModal.aiUsage.emptyTitle', 'No AI usage data available')}
          message={
            availabilityError ||
            t(
              'settingsModal.aiUsage.emptyDesc',
              'Install or enable AI Services in App Store to view daily usage.'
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

  const ratio =
    usage.dailyLocalNeuronCap > 0
      ? Math.min(100, Math.max(0, (usage.localEstimatedNeuronsUsed / usage.dailyLocalNeuronCap) * 100))
      : 0;

  return (
    <div>
      <SettingsHeader
        title={t('settingsModal.sections.aiUsage', 'AI usage')}
        description={`${t('workspace.usage.dailySummary', 'Daily local usage (UTC)')} · ${usage.utcDate}`}
        action={
          <Button variant="secondary" onClick={() => void refreshWorkspace()}>
            <RefreshCw className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
            <span>{t('workspace.refresh', 'Refresh')}</span>
          </Button>
        }
      />

      <SettingsRow
        title={t('workspace.usage.neuronsUsed', 'Estimated Neurons used')}
        description={`${usage.localEstimatedNeuronsUsed.toLocaleString()} / ${usage.dailyLocalNeuronCap.toLocaleString()} Neurons`}
        highlighted={highlightedRow === 'neurons'}
        wide
        control={
          <div
            className="w-full h-[7px] rounded-full bg-[var(--ws-fill)] overflow-hidden"
            role="progressbar"
            aria-valuenow={usage.localEstimatedNeuronsUsed}
            aria-valuemin={0}
            aria-valuemax={usage.dailyLocalNeuronCap}
            aria-label={t('workspace.usage.neuronsUsed', 'Estimated Neurons used')}
          >
            <div
              className="h-full rounded-full bg-[var(--ws-brand)] transition-all"
              style={{ width: `${ratio}%` }}
            />
          </div>
        }
      />

      <SettingsRow
        title={t('workspace.usage.requests', 'Requests today')}
        highlighted={highlightedRow === 'requests'}
        control={<span className="text-[14px] text-[var(--ws-ink)]">{usage.requestCount.toLocaleString()}</span>}
      />

      <SettingsRow
        title={t('workspace.usage.reportedTokens', 'Reported tokens')}
        description={`${t('settingsModal.aiUsage.inputOutput', 'Input / Output')}: ${usage.reportedInputTokens.toLocaleString()} / ${usage.reportedOutputTokens.toLocaleString()}`}
        control={
          <span className="text-[14px] text-[var(--ws-muted)]">
            {(usage.reportedInputTokens + usage.reportedOutputTokens).toLocaleString()}
          </span>
        }
      />

      <SettingsRow
        title={t('workspace.usage.estimatedTokens', 'Estimated tokens')}
        description={`${t('settingsModal.aiUsage.inputOutput', 'Input / Output')}: ${usage.estimatedInputTokens.toLocaleString()} / ${usage.estimatedOutputTokens.toLocaleString()}`}
        control={
          <span className="text-[14px] text-[var(--ws-muted)]">
            {(usage.estimatedInputTokens + usage.estimatedOutputTokens).toLocaleString()}
          </span>
        }
      />

      <SettingsRow
        title={t('workspace.settings.providerPolicy', 'Policy')}
        control={
          <span className="text-[14px] text-[var(--ws-muted)]">
            {usage.policy === 'free_only'
              ? t('settingsModal.ai.policyFreeOnlyShort', 'Free-first')
              : usage.policy}
          </span>
        }
      />

      <div className="mt-4 rounded-[12px] bg-[var(--ws-fill)] px-4 py-3 text-[13px] text-[var(--ws-muted)] leading-relaxed">
        {t(
          'settingsModal.aiUsage.localEstimateDisclaimer',
          'Local estimate only. Actual Cloudflare Workers AI metering is authoritative.'
        )}
      </div>
    </div>
  );
}
