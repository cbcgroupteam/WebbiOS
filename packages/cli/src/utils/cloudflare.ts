/**
 * Disabled legacy Cloudflare CLI subprocess utilities.
 *
 * Security invariant:
 * - Shell interpolation and direct child-process wrangler execution are
 *   permanently disabled fail-closed in `@webbios/cli`.
 * - Live provisioning and deployments require explicit operator-approved workflows
 *   outside local CLI helper execution.
 */

export const CLI_SUBPROCESS_DISABLED_CODE = 'CLI_SUBPROCESS_DISABLED';

export class CliSubprocessDisabledError extends Error {
  public readonly code = CLI_SUBPROCESS_DISABLED_CODE;

  constructor(operation: string) {
    super(
      `${CLI_SUBPROCESS_DISABLED_CODE}: Direct subprocess execution for "${operation}" is disabled fail-closed in @webbios/cli. Use explicit operator-approved provisioning and deployment workflows.`
    );
    this.name = 'CliSubprocessDisabledError';
  }
}

export const runWrangler = (_command: string, _cwd: string = process.cwd()): never => {
  throw new CliSubprocessDisabledError('runWrangler');
};

export const createD1Database = (_name: string, _cwd: string = process.cwd()): never => {
  throw new CliSubprocessDisabledError('createD1Database');
};
