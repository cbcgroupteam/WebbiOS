export type ExportFormat = 'txt' | 'csv';

export interface ExportColumn<T> {
  label: string;
  width?: number; // Used for txt padding, defaults to 20
  getValue: (row: T) => string | number | boolean | null | undefined;
}

export interface ExportOptions<T> {
  data: T[];
  columns: ExportColumn<T>[];
  format: ExportFormat;
  filename: string; // Without extension
  txtHeaderTitle?: string;
}

const FORMULA_INJECTION_PATTERN = /^[\t\r ]*[=+\-@\t\r]/;

/**
 * Neutralize spreadsheet formula injection and apply RFC 4180 CSV escaping.
 */
export function sanitizeCsvCell(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return '';
  let str = String(value);

  // Prevent CSV/spreadsheet formula injection (OWASP)
  if (FORMULA_INJECTION_PATTERN.test(str)) {
    str = `'${str}`;
  }

  // Escape double quotes and quote fields containing commas, quotes, or newlines
  if (str.includes('"') || str.includes(',') || str.includes('\n') || str.includes('\r')) {
    return `"${str.replace(/"/g, '""')}"`;
  }

  return str;
}

/**
 * Format rows and columns into RFC 4180 CSV string with CRLF line endings.
 */
export function formatCsvContent<T>(data: T[], columns: ExportColumn<T>[]): string {
  const headerLine = columns.map((col) => sanitizeCsvCell(col.label)).join(',');
  const rowLines = data.map((row) =>
    columns.map((col) => sanitizeCsvCell(col.getValue(row))).join(',')
  );
  return [headerLine, ...rowLines].join('\r\n');
}

/**
 * Format rows and columns into fixed-width plain text table.
 */
export function formatTxtContent<T>(
  data: T[],
  columns: ExportColumn<T>[],
  txtHeaderTitle?: string
): string {
  const pad = (str: string, len: number) => {
    const s = String(str ?? '').replace(/[\r\n]+/g, ' ');
    return s.length > len ? s.substring(0, Math.max(0, len - 3)) + '...' : s + ' '.repeat(Math.max(0, len - s.length));
  };

  let txt = `${txtHeaderTitle || 'EXPORT DATA'}\n`;
  const totalWidth = columns.reduce((sum, col) => sum + (col.width || 20), 0) + (columns.length - 1) * 3;
  txt += '='.repeat(totalWidth) + '\n\n';
  txt += columns.map((col) => pad(col.label, col.width || 20)).join(' | ') + '\n';
  txt += columns.map((col) => '-'.repeat(col.width || 20)).join('-+-') + '\n';

  data.forEach((row) => {
    txt += columns.map((col) => pad(String(col.getValue(row) ?? ''), col.width || 20)).join(' | ') + '\n';
  });

  return txt;
}

function triggerBrowserDownload(blob: Blob, downloadFilename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  try {
    link.setAttribute('href', url);
    link.setAttribute('download', downloadFilename);
    document.body.appendChild(link);
    link.click();
  } finally {
    if (link.parentNode) {
      link.parentNode.removeChild(link);
    }
    URL.revokeObjectURL(url);
  }
}

export async function exportData<T>({
  data,
  columns,
  format,
  filename,
  txtHeaderTitle,
}: ExportOptions<T>): Promise<void> {
  if (!data || data.length === 0) {
    throw new Error('No data to export');
  }

  if (format === 'txt') {
    const txt = formatTxtContent(data, columns, txtHeaderTitle);
    const blob = new Blob([txt], { type: 'text/plain;charset=utf-8;' });
    triggerBrowserDownload(blob, `${filename}.txt`);
    return;
  }

  if (format === 'csv') {
    const csv = formatCsvContent(data, columns);
    // Prefix UTF-8 BOM so spreadsheet software opens UTF-8 characters cleanly
    const blob = new Blob([new Uint8Array([0xef, 0xbb, 0xbf]), csv], {
      type: 'text/csv;charset=utf-8;',
    });
    triggerBrowserDownload(blob, `${filename}.csv`);
    return;
  }

  throw new Error(`Unsupported export format: "${String(format)}". Supported formats are "csv" and "txt".`);
}
