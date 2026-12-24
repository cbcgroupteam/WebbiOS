import { CheckCircle2, AlertTriangle, Database, Globe, Layers, ShieldCheck } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Badge } from '@webbios/ui';
import { isCompleteMaterialSummary, type SanitizedMaterialSummary } from '../../utils/lifecycle-policy';

export interface MaterialExecutorPrerequisite {
  readonly required: boolean;
  readonly mode: 'compatible' | 'self_update' | 'legacy_oauth_bootstrap' | 'unreachable';
  readonly currentVersion?: string | null;
  readonly minRequiredVersion?: string | null;
  readonly bootstrapUrl?: string;
}

export type ExecutorPrerequisiteSummary = MaterialExecutorPrerequisite;

function isSafeHttpsUrl(raw?: string): boolean {
  if (!raw) return false;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && !u.username && !u.password;
  } catch {
    return false;
  }
}

interface MaterialEffectsSummaryProps {
  material: SanitizedMaterialSummary | null | undefined;
  executorPrerequisite?: MaterialExecutorPrerequisite | null;
  compact?: boolean;
}

export const MaterialEffectsSummary = ({
  material,
  executorPrerequisite,
  compact = false,
}: MaterialEffectsSummaryProps) => {
  const { t } = useTranslation();

  if (!isCompleteMaterialSummary(material)) {
    return (
      <div
        role="alert"
        className="rounded-md border border-amber-300 bg-amber-50/80 dark:border-amber-800/60 dark:bg-amber-950/30 px-3 py-2 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2"
      >
        <AlertTriangle size={14} className="mt-0.5 flex-shrink-0" />
        <div>
          <span className="font-medium">{t('lifecycle.material.incompleteTitle')}</span>
          {material?.reason && (
            <span className="ml-1 font-mono opacity-80">({material.reason})</span>
          )}
        </div>
      </div>
    );
  }

  const compatOk = Boolean(material.compatibilityReport?.allCompatible);
  const compatChecks = material.compatibilityReport?.checks ?? [];
  const resourceDiff = material.resourceDiff ?? [];
  const migrations = material.migrations ?? [];
  const hasCoreComponentDetails = Boolean(
    material.coreApiReleaseDigest ||
      material.coreDashboardReleaseDigest ||
      material.expectedOverlayConfigVersion !== null
  );

  const actionLabel = (action: string) => {
    const key = `lifecycle.material.resourceActions.${action}`;
    const tr = t(key);
    return tr === key ? action : tr;
  };

  return (
    <div
      className={`rounded-md border border-cf-border dark:border-slate-700 bg-white/70 dark:bg-slate-900/60 text-xs space-y-2 ${
        compact ? 'p-2.5' : 'p-3'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-medium text-cf-text dark:text-slate-100">
          <ShieldCheck size={14} className="text-green-600 dark:text-green-400 flex-shrink-0" />
          <span>{t('lifecycle.material.verifiedHeading')}</span>
        </div>
        {material.targetDigest && (
          <span className="font-mono text-[11px] text-cf-gray-text dark:text-slate-400" title={material.targetDigest}>
            sha256:{material.targetDigest.slice(0, 12)}…
          </span>
        )}
      </div>

      {/* Component digests & overlay version (Core) or targetOriginHost (App) */}
      {(hasCoreComponentDetails || material.targetOriginHost) && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] font-mono text-cf-gray-text dark:text-slate-400">
          {material.coreApiReleaseDigest && (
            <span title={material.coreApiReleaseDigest}>
              {t('lifecycle.material.coreApiDigestLabel')}: {material.coreApiReleaseDigest.slice(0, 12)}…
            </span>
          )}
          {material.coreDashboardReleaseDigest && (
            <span title={material.coreDashboardReleaseDigest}>
              {t('lifecycle.material.coreDashboardDigestLabel')}: {material.coreDashboardReleaseDigest.slice(0, 12)}…
            </span>
          )}
          {material.expectedOverlayConfigVersion !== null && (
            <span>
              {t('lifecycle.material.overlayVersionLabel', { version: material.expectedOverlayConfigVersion })}
            </span>
          )}
          {material.targetOriginHost && (
            <span className="inline-flex items-center gap-1 text-cf-text dark:text-slate-200" title={material.targetOriginHost}>
              <Globe size={12} className="text-blue-600 dark:text-blue-400 flex-shrink-0" />
              <span>{t('lifecycle.material.targetHostLabel')}:</span>
              <span>{material.targetOriginHost}</span>
            </span>
          )}
        </div>
      )}

      {/* Compatibility */}
      <div className="space-y-1">
        <div className="flex flex-wrap items-center gap-1.5 text-cf-gray-text dark:text-slate-300">
          {compatOk ? (
            <CheckCircle2 size={13} className="text-green-600 dark:text-green-400 flex-shrink-0" />
          ) : (
            <AlertTriangle size={13} className="text-red-600 dark:text-red-400 flex-shrink-0" />
          )}
          <span className="font-medium text-cf-text dark:text-slate-200">{t('lifecycle.material.compatibilityLabel')}:</span>
          <span>
            {compatOk ? t('lifecycle.material.compatibleOk') : t('lifecycle.material.compatibleFail')}
          </span>
          {material.compatibilityReport?.requiredCoreRange && (
            <span className="font-mono text-[11px] opacity-80">
              (Core {material.compatibilityReport.requiredCoreRange}
              {material.compatibilityReport.activeCoreVersion
                ? ` • v${material.compatibilityReport.activeCoreVersion}`
                : ''}
              )
            </span>
          )}
        </div>
        {compatChecks.length > 0 && (
          <ul className="pl-4 list-disc space-y-0.5 text-[11px] text-cf-gray-text dark:text-slate-400">
            {compatChecks.map((chk, idx) => (
              <li
                key={`${chk.slug}-${idx}`}
                className={chk.compatible ? undefined : 'text-red-600 dark:text-red-400 font-medium'}
              >
                <span className="font-mono">{chk.slug}</span> ({chk.status})
                {chk.requiredRange ? ` • ${chk.requiredRange}` : ''} —{' '}
                {chk.compatible ? t('lifecycle.material.compatibleOk') : t('lifecycle.material.compatibleFail')}
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Resource Diff */}
      <div className="space-y-1">
        <div className="flex items-center gap-1.5 font-medium text-cf-text dark:text-slate-200">
          <Layers size={13} className="text-blue-600 dark:text-blue-400 flex-shrink-0" />
          <span>{t('lifecycle.material.resourcesLabel', { count: resourceDiff.length })}</span>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {resourceDiff.map((r, idx) => (
            <Badge key={`${r.resourceType}-${r.logicalName}-${idx}`} variant="outline" className="font-normal text-[11px] py-0 px-2">
              {actionLabel(r.action)}: {r.logicalName} ({r.resourceType})
            </Badge>
          ))}
        </div>
      </div>

      {/* Migrations */}
      <div className="space-y-1">
        <div className="flex items-center gap-1.5 font-medium text-cf-text dark:text-slate-200">
          <Database size={13} className="text-blue-600 dark:text-blue-400 flex-shrink-0" />
          <span>
            {migrations.length === 0
              ? t('lifecycle.material.migrationsZero')
              : t('lifecycle.material.migrationsCount', { count: migrations.length })}
          </span>
        </div>
        {migrations.length > 0 && (
          <ul className="pl-4 list-disc space-y-0.5 font-mono text-[11px] text-cf-gray-text dark:text-slate-400">
            {migrations.map((m) => (
              <li key={m.id}>
                {m.id} ({m.sha256.slice(0, 10)}…)
              </li>
            ))}
          </ul>
        )}
      </div>
      {/* Prerequisite Executor Upgrade (embedded strictly inside existing confirmation flow — WP-EX-03) */}
      {executorPrerequisite?.required && (
        <div
          role="status"
          className="rounded-md border border-blue-200 dark:border-blue-800/60 bg-blue-50/70 dark:bg-blue-950/30 p-2.5 text-xs text-blue-900 dark:text-blue-200 space-y-1.5"
        >
          <div className="font-medium">
            {executorPrerequisite.mode === 'self_update'
              ? t('lifecycle.material.executorSelfUpdateTitle', {
                  version: executorPrerequisite.minRequiredVersion ?? '',
                })
              : executorPrerequisite.mode === 'legacy_oauth_bootstrap'
                ? t('lifecycle.material.executorBootstrapTitle', {
                    version: executorPrerequisite.minRequiredVersion ?? '',
                  })
                : t('lifecycle.material.executorUnreachableTitle')}
          </div>
          {executorPrerequisite.mode === 'legacy_oauth_bootstrap' &&
            isSafeHttpsUrl(executorPrerequisite.bootstrapUrl) && (
              <a
                href={executorPrerequisite.bootstrapUrl}
                rel="noopener noreferrer"
                className="inline-flex items-center px-2.5 py-1 rounded bg-blue-600 hover:bg-blue-700 text-white font-medium transition-colors"
              >
                {t('lifecycle.material.executorBootstrapAction')}
              </a>
            )}
        </div>
      )}
    </div>
  );
};
