#!/usr/bin/env node

import { Command } from 'commander';
import chalk from 'chalk';
import { initCommand } from './commands/init';
import { packCommand } from './commands/pack';
import { installCommand } from './commands/install';
import { upgradeCommand } from './commands/upgrade';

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
