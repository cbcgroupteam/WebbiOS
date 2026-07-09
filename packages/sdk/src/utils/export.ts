export type ExportFormat = 'txt' | 'csv' | 'xlsx';

export interface ExportColumn<T> {
  label: string;
  width?: number; // Used for txt padding, defaults to 20
  getValue: (row: T) => string | number | boolean;
}

export interface ExportOptions<T> {
  data: T[];
  columns: ExportColumn<T>[];
  format: ExportFormat;
  filename: string; // Without extension
  txtHeaderTitle?: string;
}

export async function exportData<T>({ data, columns, format, filename, txtHeaderTitle }: ExportOptions<T>): Promise<void> {
  if (!data || data.length === 0) {
    throw new Error('No data to export');
  }

  // Create a normalized array of objects for XLSX/CSV
  const normalizedData = data.map(row => {
    const obj: Record<string, any> = {};
    columns.forEach(col => {
      obj[col.label] = col.getValue(row);
    });
    return obj;
  });

  if (format === 'txt') {
    const pad = (str: string, len: number) => {
      const s = String(str || '');
      return s.length > len ? s.substring(0, len - 3) + '...' : (s + ' '.repeat(len - s.length));
    };

    let txt = `${txtHeaderTitle || 'EXPORT DATA'}\n`;
    
    // Calculate total width for the separator line
    const totalWidth = columns.reduce((sum, col) => sum + (col.width || 20), 0) + (columns.length - 1) * 3;
    txt += '='.repeat(totalWidth) + '\n\n';

    // Header
    txt += columns.map(col => pad(col.label, col.width || 20)).join(' | ') + '\n';
    txt += columns.map(col => '-'.repeat(col.width || 20)).join('-+-') + '\n';

    // Rows
    data.forEach(row => {
      txt += columns.map(col => pad(String(col.getValue(row)), col.width || 20)).join(' | ') + '\n';
    });

    const blob = new Blob([txt], { type: 'text/plain;charset=utf-8;' });
    const link = document.createElement("a");
    const url = URL.createObjectURL(blob);
    link.setAttribute("href", url);
    link.setAttribute("download", `${filename}.txt`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    
  } else {
    // Dynamic import to avoid bloating bundle for those not exporting
    const XLSX = await import('xlsx');
    
    const ws = XLSX.utils.json_to_sheet(normalizedData);
    
    if (format === 'csv') {
      const csv = XLSX.utils.sheet_to_csv(ws);
      // Add BOM to fix UTF-8 encoding in Excel
      const blob = new Blob([new Uint8Array([0xEF, 0xBB, 0xBF]), csv], { type: 'text/csv;charset=utf-8;' });
      const link = document.createElement("a");
      const url = URL.createObjectURL(blob);
      link.setAttribute("href", url);
      link.setAttribute("download", `${filename}.csv`);
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    } else if (format === 'xlsx') {
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, "Sheet1");
      XLSX.writeFile(wb, `${filename}.xlsx`);
    }
  }
}
