import * as XLSX from 'xlsx';
import { upperPartName } from '../../../servicios/utils/recommended-parts.util';

/**
 * Plantilla Excel para POST /api/subcategory-recommended-parts/import-excel/
 * Headers: subcategory_id, name, description, sort_order, is_active
 */
export function downloadRecommendedPartsExcelTemplate(): void {
  const headers = [
    'subcategory_id',
    'name',
    'description',
    'sort_order',
    'is_active',
  ] as const;
  const example = [3, 'SELLO EJE', 'Sello del eje principal', 1, 'si'];
  const ws = XLSX.utils.aoa_to_sheet([headers as unknown as string[], example]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Partes');
  XLSX.writeFile(wb, 'plantilla_partes_recomendadas.xlsx');
}

/** Reescribe la columna `name` en mayúsculas antes de enviarla al API. */
export async function workbookWithUppercaseNames(file: File): Promise<File> {
  const buf = await file.arrayBuffer();
  const wb = XLSX.read(buf, { type: 'array' });
  for (const sheetName of wb.SheetNames) {
    const ws = wb.Sheets[sheetName];
    if (!ws) continue;
    const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(ws, { defval: '' });
    if (!rows.length) continue;
    const headers = Object.keys(rows[0]);
    const nameKey = headers.find((header) => header.trim().toLowerCase() === 'name');
    if (!nameKey) continue;
    for (const row of rows) {
      const raw = row[nameKey];
      if (raw == null || !String(raw).trim()) continue;
      row[nameKey] = upperPartName(String(raw));
    }
    wb.Sheets[sheetName] = XLSX.utils.json_to_sheet(rows, { header: headers });
  }
  const lower = file.name.toLowerCase();
  const bookType = lower.endsWith('.xls') && !lower.endsWith('.xlsx') ? 'xls' : 'xlsx';
  const bytes = XLSX.write(wb, { bookType, type: 'array' }) as number[];
  return new File([new Uint8Array(bytes)], file.name, {
    type: file.type || 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
}
