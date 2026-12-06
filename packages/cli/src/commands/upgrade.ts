import chalk from 'chalk';
import fs from 'fs';
import path from 'path';

export interface UpgradeOptions {
  planOnly?: boolean;
  cwd?: string;
}

export interface UpgradePlanResult {
  ok: true;
  exitCode: 0;
  executionStatus: 'PLAN_ONLY_NO_UPGRADE';
  workspaceDir: string;
  detectedCoreVersion: string | null;
  migrationSqlCount: number;
  requiredGates: readonly string[];
  safetyInvariants: {
    filesModified: 0;
    remoteOperationsExecuted: false;
    signedReleaseVerified: false;
    fakeSuccessEmitted: false;
  };
}

/**
 * Read-only Core upgrade gate checklist (`--plan-only`) or explicit fail-closed deferred error
 * by default (replaces legacy placeholder fake-success output).
 */
export const upgradeCommand = async (options: UpgradeOptions = {}): Promise<UpgradePlanResult> => {
  const workspaceDir = path.resolve(options.cwd || process.cwd());
  const rootPkgPath = path.join(workspaceDir, 'package.json');
  const migrationsDir = path.join(workspaceDir, 'apps', 'api', 'migrations');

  let detectedCoreVersion: string | null = null;
  if (fs.existsSync(rootPkgPath) && fs.lstatSync(rootPkgPath).isFile()) {
    try {
      const parsed = JSON.parse(fs.readFileSync(rootPkgPath, 'utf8')) as Record<string, unknown>;
      if (typeof parsed.version === 'string' && parsed.version.trim()) {
        detectedCoreVersion = parsed.version.trim();
      }
    } catch {
      detectedCoreVersion = null;
    }
  }

  const migrationSqlCount =
    fs.existsSync(migrationsDir) && fs.lstatSync(migrationsDir).isDirectory()
      ? fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).length
      : 0;

  if (options.planOnly === true) {
    const plan: UpgradePlanResult = {
      ok: true,
      exitCode: 0,
      executionStatus: 'PLAN_ONLY_NO_UPGRADE',
      workspaceDir,
      detectedCoreVersion,
      migrationSqlCount,
      requiredGates: [
        'Signed Layer 2A Release Descriptor (wb-release-descriptor+jwt) digest verification',
        'Signed Layer 2B channel promotion approval',
        'Operator-approved backup & versioned migration rollout',
        'Post-deploy readiness and rollback verification',
      ],
      safetyInvariants: {
        filesModified: 0,
        remoteOperationsExecuted: false,
        signedReleaseVerified: false,
        fakeSuccessEmitted: false,
      },
    };

    console.log(chalk.cyan('=== WebbiOS Core Upgrade Plan (Read-Only / No Upgrade Executed) ==='));
    console.log(
      chalk.gray(
        `Workspace: ${workspaceDir} | Core version: ${detectedCoreVersion ?? 'unknown'} | Migrations: ${migrationSqlCount} SQL files`
      )
    );
    console.log(
      chalk.yellow(
        'Execution status: PLAN_ONLY_NO_UPGRADE (0 files modified, 0 remote deployments, signed release & operator approval required).'
      )
    );
    return plan;
  }

  throw new Error(
    'DEFERRED_UPGRADE_DISABLED: Automated Core upgrades via "webbi upgrade" are deferred and disabled until signed Layer 2A Release Descriptor verification and operator-approved rollout workflows are authorized. ' +
      'Run "webbi upgrade --plan-only" for read-only preflight checks.'
  );
};
