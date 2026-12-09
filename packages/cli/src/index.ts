#!/usr/bin/env node

import { Command } from 'commander';
import chalk from 'chalk';
import { initCommand } from './commands/init';
import { packCommand } from './commands/pack';
import { installCommand } from './commands/install';
import { upgradeCommand } from './commands/upgrade';
import { bootstrapCommand, BootstrapDomainMode } from './commands/bootstrap';
import { applyPlanCommand } from './commands/apply-plan';

async function runAction(fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'CLI command failed';
    console.error(chalk.red(`Error: ${message}`));
    process.exitCode = 1;
  }
}

export function createCliProgram(): Command {
  const program = new Command();

  program
    .name('webbi')
    .description('WebbiOS Command Line Interface (Local Safe Validation & Packaging)')
    .version('1.0.0');

  program
    .command('init')
    .description('Run read-only local initialization preflight (--plan-only); live provisioning is disabled')
    .option('--plan-only', 'Run safe read-only preflight checks without modifying files or provisioning resources', false)
    .option('--cwd <dir>', 'Workspace directory to inspect')
    .action(async (opts: { planOnly?: boolean; cwd?: string }) => {
      await runAction(() => initCommand({ planOnly: Boolean(opts.planOnly), cwd: opts.cwd }));
    });

  program
    .command('pack')
    .description('Locally validate manifest and package an App directory into a bounded .zip archive')
    .option('-s, --source <dir>', 'Local source directory to package (or set WEBBIOS_PACK_SOURCE)')
    .option('-m, --manifest <file>', 'Explicit path to app.manifest.json (defaults to <source>/app.manifest.json)')
    .option('-o, --output <file>', 'Output .zip archive path (refuses overwrite by default)')
    .option('--allow-draft-v2', 'Explicitly allow DRAFT schemaVersion 2.0.0 manifests (NOT OFFICIAL)', false)
    .option('--overwrite', 'Explicitly allow replacing an existing output archive', false)
    .option('--cwd <dir>', 'Working directory for resolving relative paths')
    .action(
      async (opts: {
        source?: string;
        manifest?: string;
        output?: string;
        allowDraftV2?: boolean;
        overwrite?: boolean;
        cwd?: string;
      }) => {
        await runAction(() =>
          packCommand({
            sourceDir: opts.source,
            manifestPath: opts.manifest,
            outputFile: opts.output,
            allowDraftV2: Boolean(opts.allowDraftV2),
            overwrite: Boolean(opts.overwrite),
            cwd: opts.cwd,
          })
        );
      }
    );

  program
    .command('install')
    .description('Validate a local App .zip archive in memory (--plan-only); live deployment is disabled')
    .argument('<zip-file>', 'Path to the local .zip archive')
    .option('--plan-only', 'Run safe in-memory validation and emit a read-only installation plan', false)
    .option('--allow-draft-v2', 'Explicitly allow DRAFT schemaVersion 2.0.0 manifests (NOT OFFICIAL)', false)
    .option('--cwd <dir>', 'Working directory for resolving relative paths')
    .action(async (zipFile: string, opts: { planOnly?: boolean; allowDraftV2?: boolean; cwd?: string }) => {
      await runAction(() =>
        installCommand(zipFile, {
          planOnly: Boolean(opts.planOnly),
          allowDraftV2: Boolean(opts.allowDraftV2),
          cwd: opts.cwd,
        })
      );
    });

  program
    .command('upgrade')
    .description('Run read-only Core upgrade preflight (--plan-only); automated remote upgrades are disabled')
    .option('--plan-only', 'Emit read-only upgrade preflight gates without mutating files or deploying', false)
    .option('--cwd <dir>', 'Workspace directory to inspect')
    .action(async (opts: { planOnly?: boolean; cwd?: string }) => {
      await runAction(() => upgradeCommand({ planOnly: Boolean(opts.planOnly), cwd: opts.cwd }));
    });

  program
    .command('bootstrap')
    .description('Generate offline instance runtime overlay, migration digest inventory, and local ES256 keypairs')
    .requiredOption('--instance-id <id>', 'Unique instance identifier (2-64 chars)')
    .option('--domain-mode <mode>', 'Domain deployment mode: free_domain or custom_domain', 'free_domain')
    .requiredOption('--admin-origin <origin>', 'Exact HTTPS Dashboard admin origin')
    .requiredOption('--api-base-url <url>', 'Exact canonical HTTPS Core Admin API URL ending in /v1/admin')
    .requiredOption('--dashboard-release-digest <sha256>', '64-char hex SHA-256 digest of the immutable Dashboard release artifact')
    .option('--core-release-digest <sha256>', 'Optional 64-char hex SHA-256 digest of the Core release descriptor')
    .option('--config-version <n>', 'Positive integer runtime overlay version', '1')
    .option('--out-dir <dir>', 'Local directory where overlay and 0600 keypairs will be written (offline only)')
    .option('--overwrite', 'Explicitly allow replacing existing local output files', false)
    .option('--plan-only', 'Validate inputs and inventory migrations without writing files or emitting keys', false)
    .option('--cwd <dir>', 'Workspace directory to inspect for Core SQL migrations')
    .action(
      async (opts: {
        instanceId: string;
        domainMode?: string;
        adminOrigin: string;
        apiBaseUrl: string;
        dashboardReleaseDigest: string;
        coreReleaseDigest?: string;
        configVersion?: string;
        outDir?: string;
        overwrite?: boolean;
        planOnly?: boolean;
        cwd?: string;
      }) => {
        await runAction(() =>
          bootstrapCommand({
            instanceId: opts.instanceId,
            domainMode: opts.domainMode as BootstrapDomainMode,
            adminOrigin: opts.adminOrigin,
            apiBaseUrl: opts.apiBaseUrl,
            dashboardReleaseDigest: opts.dashboardReleaseDigest,
            coreReleaseDigest: opts.coreReleaseDigest,
            configVersion: opts.configVersion ? Number(opts.configVersion) : 1,
            outDir: opts.outDir,
            overwrite: Boolean(opts.overwrite),
            planOnly: Boolean(opts.planOnly),
            cwd: opts.cwd,
          })
        );
      }
    );

  program
    .command('apply-plan')
    .description('Offline verifier for canonical operation plans and optional .zip bundles (--plan-only); live execution is disabled')
    .requiredOption('--plan <file>', 'Path to local operation plan JSON document')
    .option('--archive <zip-file>', 'Optional local .zip release artifact to verify in memory against bundleSha256')
    .option('--plan-only', 'Verify plan canonical hash and optional archive strictly offline without executing', false)
    .option('--allow-draft-v2', 'Explicitly allow DRAFT schemaVersion 2.0.0 manifests when verifying an archive', false)
    .option('--cwd <dir>', 'Working directory for resolving relative paths')
    .action(
      async (opts: {
        plan: string;
        archive?: string;
        planOnly?: boolean;
        allowDraftV2?: boolean;
        cwd?: string;
      }) => {
        await runAction(() =>
          applyPlanCommand(opts.plan, opts.archive, {
            planOnly: Boolean(opts.planOnly),
            allowDraftV2: Boolean(opts.allowDraftV2),
            cwd: opts.cwd,
          })
        );
      }
    );

  return program;
}

if (require.main === module) {
  const program = createCliProgram();
  if (!process.argv.slice(2).length) {
    program.outputHelp();
  } else {
    void program.parseAsync(process.argv);
  }
}
