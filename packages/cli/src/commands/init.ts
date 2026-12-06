import chalk from 'chalk';
import fs from 'fs';
import path from 'path';

export interface InitOptions {
  planOnly?: boolean;
  cwd?: string;
}

export interface InitPlanResult {
  ok: true;
  exitCode: 0;
  executionStatus: 'PLAN_ONLY_NO_PROVISIONING';
  workspaceDir: string;
  checks: {
    apiWranglerTomlFound: boolean;
    migrationsDirFound: boolean;
    migrationSqlCount: number;
    dbPackageFound: boolean;
  };
  safetyInvariants: {
    filesModified: 0;
    cloudflareExecuted: false;
    remoteMigrationsExecuted: false;
    configOverwritten: false;
    sharedDbBound: false;
  };
}

/**
 * Read-only local initialization preflight planner (`--plan-only`) or explicit fail-closed
 * deferred error by default.
 *
 * Security invariants (WP-P2-03):
 * - Zero Cloudflare / wrangler execution, zero D1 database creation, zero `wrangler.toml`
 *   mutation, zero `.webbi/config.json` writes, zero remote migrations/seeding/deployment.
 */
export const initCommand = async (options: InitOptions = {}): Promise<InitPlanResult> => {
  const workspaceDir = path.resolve(options.cwd || process.cwd());
  const wranglerPath = path.join(workspaceDir, 'apps', 'api', 'wrangler.toml');
  const migrationsDir = path.join(workspaceDir, 'apps', 'api', 'migrations');
  const dbPkgPath = path.join(workspaceDir, 'packages', 'db', 'package.json');

  const apiWranglerTomlFound = fs.existsSync(wranglerPath) && fs.lstatSync(wranglerPath).isFile();
  const migrationsDirFound = fs.existsSync(migrationsDir) && fs.lstatSync(migrationsDir).isDirectory();
  const migrationSqlCount = migrationsDirFound
    ? fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).length
    : 0;
  const dbPackageFound = fs.existsSync(dbPkgPath) && fs.lstatSync(dbPkgPath).isFile();

  if (options.planOnly === true) {
    const plan: InitPlanResult = {
      ok: true,
      exitCode: 0,
      executionStatus: 'PLAN_ONLY_NO_PROVISIONING',
      workspaceDir,
      checks: {
        apiWranglerTomlFound,
        migrationsDirFound,
        migrationSqlCount,
        dbPackageFound,
      },
      safetyInvariants: {
        filesModified: 0,
        cloudflareExecuted: false,
        remoteMigrationsExecuted: false,
        configOverwritten: false,
        sharedDbBound: false,
      },
    };

    console.log(chalk.cyan('=== WebbiOS Core Init Plan (Read-Only / No Provisioning) ==='));
    console.log(chalk.gray(`Workspace: ${workspaceDir}`));
    console.log(
      chalk.gray(
        `Checks: api/wrangler.toml=${apiWranglerTomlFound} | migrations=${migrationSqlCount} SQL files | packages/db=${dbPackageFound}`
      )
    );
    console.log(
      chalk.yellow(
        'Execution status: PLAN_ONLY_NO_PROVISIONING (0 files modified, 0 Cloudflare commands, 0 remote migrations).'
      )
    );
    return plan;
  }

  throw new Error(
    'DEFERRED_INIT_DISABLED: Automated Cloudflare D1/Worker provisioning, wrangler.toml mutation, remote migration, and seeding via "webbi init" are disabled. ' +
      'Run "webbi init --plan-only" for read-only local preflight checks, or use explicit operator-approved provisioning workflows.'
  );
};
