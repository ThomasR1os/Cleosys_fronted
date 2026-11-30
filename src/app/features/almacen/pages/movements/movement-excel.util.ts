import * as XLSX from 'xlsx';
import type { MovementType, WarehouseMovementWrite } from '../../models/almacen.models';

/**
 * Plantilla / parseo para movimientos de almacén.
 *
 * Columnas obligatorias: sku, warehouse_id, owner_company_id, movement_type, cant
 * Opcionales: observation, creation_date
 *
 * Ejemplo unitario:
 * POST /api/almacen/warehouse-movements/
 * { warehouse: 1, product: 10, owner_company: 2, cant: "5.00",
 *   movement_type: "ENTRADA", observation: "Ingreso CDP en almacén Leo" }
 */
export const MOVEMENT_IMPORT_HEADERS = [
  'sku',
  'warehouse_id',
  'owner_company_id',
  'movement_type',
  'cant',
  'observation',
  'creation_date',
] as const;

export const MOVEMENT_IMPORT_MAX_ROWS = 5000;

/** Progreso visual: actualizar cada N filas para no saturar Angular. */
export const MOVEMENT_IMPORT_PROGRESS_EVERY = 5;

export type ParsedMovementExcelRow = {
  excelRow: number;
  sku: string;
  warehouse_id: number;
  owner_company_id: number;
  movement_type: MovementType;
  cant: string;
  observation?: string;
  creation_date?: string;
};

export type MovementExcelParseResult =
  | { ok: true; rows: ParsedMovementExcelRow[] }
  | { ok: false; error: string };

export function downloadMovementExcelTemplate(): void {
  const headers = [...MOVEMENT_IMPORT_HEADERS];
  const rows: (string | number)[][] = [
    headers,
    ['SKU-EJEMPLO-001', 1, 2, 'ENTRADA', '5.00', 'Ingreso CDP en almacén Leo', ''],
    ['SKU-EJEMPLO-001', 1, 2, 'SALIDA', 2, 'Entrega a cliente', '2026-03-15 14:30'],
    ['SKU-EJEMPLO-001', 1, 2, 'ENTRADA', 10, 'Ingreso de compra', '2026-03-15'],
  ];
  const ws = XLSX.utils.aoa_to_sheet(rows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Movimientos');
  XLSX.writeFile(wb, 'plantilla_movimientos_almacen.xlsx');
}

function cellStr(value: unknown): string {
  if (value == null) return '';
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, '0');
    const d = String(value.getDate()).padStart(2, '0');
    const hh = String(value.getHours()).padStart(2, '0');
    const mm = String(value.getMinutes()).padStart(2, '0');
    if (value.getHours() || value.getMinutes() || value.getSeconds()) {
      return `${y}-${m}-${d} ${hh}:${mm}`;
    }
    return `${y}-${m}-${d}`;
  }
  return String(value).trim();
}

const REQUIRED_FIELDS = ['sku', 'warehouse_id', 'owner_company_id', 'movement_type', 'cant'] as const;

function sheetMatrix(sheet: XLSX.WorkSheet | undefined): unknown[][] {
  if (!sheet) return [];
  return XLSX.utils.sheet_to_json<unknown[]>(sheet, {
    header: 1,
    defval: '',
    raw: true,
  });
}

/** Índice de la hoja visible al guardar el Excel (`workbookView activeTab`). */
function activeSheetIndex(workbook: XLSX.WorkBook): number | null {
  const views = (workbook.Workbook as { WBView?: { activeTab?: number }[] } | undefined)?.WBView;
  const index = views?.[0]?.activeTab;
  if (typeof index !== 'number' || !Number.isInteger(index)) return null;
  if (index < 0 || index >= workbook.SheetNames.length) return null;
  return index;
}

function dataRowCount(matrix: unknown[][]): number {
  let count = 0;
  for (let i = 1; i < matrix.length; i++) {
    if (!isBlankRow(matrix[i] as unknown[] | undefined)) count += 1;
  }
  return count;
}

/**
 * Importa la hoja que el usuario tiene abierta.
 * Una copia posterior del archivo (con warehouse_id 1 de la plantilla) no pisa esa hoja.
 * Si la hoja abierta es solo la plantilla corta y otra trae los datos, se usa la de más filas.
 */
function sheetMatrixToImport(workbook: XLSX.WorkBook): unknown[][] | null {
  const candidates: { matrix: unknown[][]; index: number; rows: number }[] = [];
  workbook.SheetNames.forEach((name, index) => {
    const matrix = sheetMatrix(workbook.Sheets[name]);
    if (!matrix.length) return;
    const headerIndex = indexHeaders(matrix[0] ?? []);
    if (!REQUIRED_FIELDS.every((field) => headerIndex.has(field))) return;
    const rows = dataRowCount(matrix);
    if (rows === 0) return;
    candidates.push({ matrix, index, rows });
  });
  if (!candidates.length) return null;
  if (candidates.length === 1) return candidates[0].matrix;

  const active = activeSheetIndex(workbook);
  const activeHit = active == null ? undefined : candidates.find((item) => item.index === active);
  if (activeHit) {
    const biggestOther = candidates.reduce(
      (max, item) => (item.index === activeHit.index ? max : Math.max(max, item.rows)),
      0,
    );
    const otherIsTheData =
      biggestOther > activeHit.rows * 2 && biggestOther >= activeHit.rows + 20;
    if (!otherIsTheData) return activeHit.matrix;
  }

  return candidates.reduce((best, item) => (item.rows > best.rows ? item : best)).matrix;
}

const HEADER_TO_FIELD: Record<string, string> = {
  sku: 'sku',
  codigo: 'sku',
  codigo_sku: 'sku',
  warehouse_id: 'warehouse_id',
  almacen_id: 'warehouse_id',
  id_almacen: 'warehouse_id',
  warehouse: 'warehouse_id',
  owner_company_id: 'owner_company_id',
  empresa_id: 'owner_company_id',
  id_empresa: 'owner_company_id',
  owner_company: 'owner_company_id',
  company_id: 'owner_company_id',
  empresa: 'owner_company_id',
  movement_type: 'movement_type',
  tipo: 'movement_type',
  cant: 'cant',
  cantidad: 'cant',
  observation: 'observation',
  observacion: 'observation',
  creation_date: 'creation_date',
  fecha: 'creation_date',
};

function slugHeader(value: unknown): string {
  return cellStr(value)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
}

/**
 * Índice de columna por campo canónico.
 * Si hay alias y el nombre oficial, gana el oficial (no el de la izquierda).
 */
function indexHeaders(headerCells: unknown[]): Map<string, number> {
  const found = new Map<string, { index: number; official: boolean }>();
  headerCells.forEach((cell, index) => {
    const slug = slugHeader(cell);
    const field = HEADER_TO_FIELD[slug];
    if (!field) return;
    const official = slug === field || slug === 'owner_company_id' || slug === 'warehouse_id';
    const prev = found.get(field);
    if (!prev || (official && !prev.official)) {
      found.set(field, { index, official });
    }
  });
  const index = new Map<string, number>();
  for (const [field, hit] of found) index.set(field, hit.index);
  return index;
}

function isBlankRow(row: unknown[] | undefined): boolean {
  if (!row || row.length === 0) return true;
  return row.every((cell) => cellStr(cell) === '');
}

/** Entero ≥ 1 de la celda. No hay valor por defecto: 2 se queda en 2. */
function parseIntCell(raw: unknown, field: string, excelRow: number): number | { error: string } {
  const value = unwrapCell(raw);
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1) return value;
  const text = cellStr(value).replace(/\.0$/, '').replace(/,0$/, '');
  if (!text) return { error: `Fila ${excelRow}: ${field} es obligatorio.` };
  const n = Number(text);
  if (!Number.isInteger(n) || n < 1) {
    return { error: `Fila ${excelRow}: ${field} debe ser un entero.` };
  }
  return n;
}

function unwrapCell(raw: unknown): unknown {
  if (raw && typeof raw === 'object' && !(raw instanceof Date)) {
    const cell = raw as { v?: unknown; result?: unknown };
    if (cell.v != null && cell.v !== '') return cell.v;
    if (cell.result != null && cell.result !== '') return cell.result;
  }
  return raw;
}

function parseCant(raw: unknown, excelRow: number): string | { error: string } {
  let text = cellStr(raw).replace(/\s/g, '');
  if (!text) return { error: `Fila ${excelRow}: cant es obligatorio.` };
  if (text.includes(',') && text.includes('.')) {
    if (text.lastIndexOf(',') > text.lastIndexOf('.')) {
      text = text.replace(/\./g, '').replace(',', '.');
    } else {
      text = text.replace(/,/g, '');
    }
  } else if (text.includes(',')) {
    text = text.replace(',', '.');
  }
  const n = Number(text);
  if (!Number.isFinite(n) || n <= 0) {
    return { error: `Fila ${excelRow}: cant debe ser un número mayor que 0.` };
  }
  // Misma forma que el alta manual: decimal en texto.
  const fixed = n.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
  if (!fixed.includes('.')) return `${fixed}.00`;
  const decimals = fixed.split('.')[1] ?? '';
  if (decimals.length < 2) return `${fixed}${'0'.repeat(2 - decimals.length)}`;
  return fixed;
}

function parseMovementType(raw: unknown, excelRow: number): MovementType | { error: string } {
  const text = cellStr(raw).toUpperCase();
  if (text === 'ENTRADA' || text === 'SALIDA') return text;
  return { error: `Fila ${excelRow}: movement_type debe ser ENTRADA o SALIDA.` };
}

/**
 * Lee el Excel en el navegador y valida columnas / tipos básicos.
 * La resolución SKU → product id y el POST quedan en el componente.
 */
export async function parseMovementExcelFile(file: File): Promise<MovementExcelParseResult> {
  let buffer: ArrayBuffer;
  try {
    buffer = await file.arrayBuffer();
  } catch {
    return { ok: false, error: 'No se pudo leer el archivo Excel.' };
  }

  let workbook: XLSX.WorkBook;
  try {
    workbook = XLSX.read(buffer, { type: 'array', cellDates: true });
  } catch {
    return { ok: false, error: 'No se pudo leer el Excel. Use un archivo .xlsx.' };
  }

  const matrix = sheetMatrixToImport(workbook);
  if (!matrix) {
    return { ok: false, error: 'Faltan columnas: sku, warehouse_id, owner_company_id, movement_type, cant.' };
  }

  const headerIndex = indexHeaders(matrix[0] ?? []);
  const col = (name: string): number => headerIndex.get(name) ?? -1;
  const required = REQUIRED_FIELDS;
  const missing = required.filter((name) => col(name) < 0);
  if (missing.length) {
    return { ok: false, error: `Faltan columnas: ${missing.join(', ')}.` };
  }

  const rows: ParsedMovementExcelRow[] = [];
  for (let i = 1; i < matrix.length; i++) {
    const excelRow = i + 1;
    const line = matrix[i] as unknown[];
    if (isBlankRow(line)) continue;

    const sku = cellStr(line[col('sku')]);
    if (!sku) return { ok: false, error: `Fila ${excelRow}: sku es obligatorio.` };

    const warehouse = parseIntCell(line[col('warehouse_id')], 'warehouse_id', excelRow);
    if (typeof warehouse === 'object') return { ok: false, error: warehouse.error };

    const owner = parseIntCell(line[col('owner_company_id')], 'owner_company_id', excelRow);
    if (typeof owner === 'object') return { ok: false, error: owner.error };

    const movement_type = parseMovementType(line[col('movement_type')], excelRow);
    if (typeof movement_type === 'object') return { ok: false, error: movement_type.error };

    const cant = parseCant(line[col('cant')], excelRow);
    if (typeof cant === 'object') return { ok: false, error: cant.error };

    const observationIdx = col('observation');
    const observation =
      observationIdx >= 0 ? cellStr(line[observationIdx]) || undefined : undefined;
    if (observation && observation.length > 500) {
      return { ok: false, error: `Fila ${excelRow}: observation admite hasta 500 caracteres.` };
    }

    const creationIdx = col('creation_date');
    const creation_date =
      creationIdx >= 0 ? cellStr(line[creationIdx]) || undefined : undefined;

    rows.push({
      excelRow,
      sku,
      warehouse_id: warehouse,
      owner_company_id: owner,
      movement_type,
      cant,
      observation,
      creation_date,
    });
  }

  if (!rows.length) {
    return { ok: false, error: 'El archivo no tiene filas de movimientos.' };
  }
  if (rows.length > MOVEMENT_IMPORT_MAX_ROWS) {
    return {
      ok: false,
      error: `Máximo ${MOVEMENT_IMPORT_MAX_ROWS} filas por archivo (hay ${rows.length}).`,
    };
  }

  return { ok: true, rows };
}

export function movementRowToWrite(
  row: ParsedMovementExcelRow,
  productId: number,
): WarehouseMovementWrite {
  const body: WarehouseMovementWrite = {
    warehouse: Number(row.warehouse_id),
    product: Number(productId),
    owner_company: Number(row.owner_company_id),
    cant: row.cant,
    movement_type: row.movement_type,
  };
  if (row.observation) body.observation = row.observation;
  if (row.creation_date) body.creation_date = row.creation_date;
  return body;
}
