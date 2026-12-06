import chalk from 'chalk';
import fs from 'fs';
import path from 'path';
import AdmZip from 'adm-zip';

export interface PackOptions {
  sourceDir?: string;
  dbDir?: string;
  outputFile?: string;
  slug?: string;
  name?: string;
  version?: string;
}

export const packCommand = async (options: PackOptions = {}) => {
  console.log(chalk.blue('📦 Packaging WebbiOS App...'));

  const rawSourceDir = options.sourceDir || process.env.WEBBIOS_PACK_SOURCE;
  if (!rawSourceDir) {
    throw new Error(
      'Missing source directory. Provide options.sourceDir or set WEBBIOS_PACK_SOURCE (hardcoded external repository paths are forbidden).'
    );
  }

  const appSourceDir = path.resolve(process.cwd(), rawSourceDir);
  const dbDir = options.dbDir ? path.resolve(process.cwd(), options.dbDir) : null;

  if (!fs.existsSync(appSourceDir)) {
    throw new Error(`Directory not found: ${appSourceDir}`);
  }

  const slug = options.slug || path.basename(appSourceDir);
  const name = options.name || slug;
  const version = options.version || '1.0.0';

  const zip = new AdmZip();

  const srcPath = path.join(appSourceDir, 'src');
  if (fs.existsSync(srcPath)) {
    zip.addLocalFolder(srcPath, 'worker/src');
  }
  const pkgPath = path.join(appSourceDir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    zip.addLocalFile(pkgPath, 'worker');
  }

  if (dbDir && fs.existsSync(path.join(dbDir, 'src', 'schema.ts'))) {
    zip.addLocalFile(path.join(dbDir, 'src', 'schema.ts'), 'db');
  }

  const manifest = {
    name,
    slug,
    version,
    type: 'app',
  };
  zip.addFile('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));

  const outputPath = path.resolve(process.cwd(), options.outputFile || `${slug}-v${version}.zip`);
  zip.writeZip(outputPath);

  console.log(chalk.green(`✅ Packaged successfully into ${outputPath}`));
};
