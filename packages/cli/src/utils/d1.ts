/**
 * Disabled legacy Drizzle CLI subprocess utility.
 *
 * Security invariant:
 * - Direct child-process `drizzle-kit push:sqlite` execution is permanently
 *   disabled fail-closed in `@webbios/cli`.
 * - Schema changes must use versioned additive migrations via operator-approved
 *   workflows rather than implicit `drizzle-kit push`.
 */

import { CliSubprocessDisabledError } from './cloudflare';

export const runDrizzlePush = (_cwd: string = process.cwd()): never => {
  throw new CliSubprocessDisabledError('runDrizzlePush');
};
