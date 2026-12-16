/**
 * Lightweight Node.js 24+ module hook for executing TypeScript `node:test` suites
 * directly via `node --import ./tools/ts-test-loader.mjs --test <files...>`.
 *
 * Uses the repository's existing `typescript` compiler to transpile `.ts`/`.tsx`
 * modules on the fly and resolves extensionless relative imports cleanly with
 * zero additional third-party dependencies.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, extname, resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const CANDIDATE_SUFFIXES = [
  '.ts',
  '.tsx',
  '.mts',
  '.mjs',
  '.js',
  '/index.ts',
  '/index.tsx',
  '/index.js',
];

const REPO_ROOT = resolvePath(dirname(fileURLToPath(import.meta.url)), '..');

function resolveWithSuffix(basePath) {
  if (existsSync(basePath) && statSync(basePath).isFile()) {
    return basePath;
  }
  for (const suffix of CANDIDATE_SUFFIXES) {
    const candidate = `${basePath}${suffix}`;
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith('file:') && !context.parentURL.includes('/node_modules/')) {
      if (specifier.startsWith('./') || specifier.startsWith('../')) {
        const parentDir = dirname(fileURLToPath(context.parentURL));
        const matched = resolveWithSuffix(resolvePath(parentDir, specifier));
        if (matched) {
          return nextResolve(pathToFileURL(matched).href, context);
        }
      } else if (specifier.startsWith('@webbios/')) {
        const rest = specifier.slice('@webbios/'.length);
        const [pkgName, ...subpath] = rest.split('/');
        const base =
          subpath.length > 0
            ? resolvePath(REPO_ROOT, 'packages', pkgName, ...subpath)
            : resolvePath(REPO_ROOT, 'packages', pkgName, 'src', 'index.ts');
        const matched = resolveWithSuffix(base);
        if (matched) {
          return nextResolve(pathToFileURL(matched).href, context);
        }
      }
    }
    return nextResolve(specifier, context);
  },

  load(url, context, nextLoad) {
    if (url.startsWith('file:')) {
      const filePath = fileURLToPath(url);
      const ext = extname(filePath);
      if (ext === '.ts' || ext === '.tsx' || ext === '.mts') {
        const source = readFileSync(filePath, 'utf8');
        const { outputText } = ts.transpileModule(source, {
          fileName: filePath,
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
            jsx: ts.JsxEmit.ReactJSX,
            esModuleInterop: true,
            sourceMap: false,
          },
        });
        return {
          format: 'module',
          shortCircuit: true,
          source: outputText,
        };
      }
    }
    return nextLoad(url, context);
  },
});
