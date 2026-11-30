import type {
  SubcategoryRecommendedPart,
  SubcategoryRecommendedPartWritePayload,
} from '../models/servicios.models';

/** Nombre de parte tal como debe persistirse: sin espacios extremos y en mayúsculas. */
export function upperPartName(name: string): string {
  return name.trim().toLocaleUpperCase('es-PE');
}

export interface RecommendedPartPatch {
  id: number;
  body: Partial<SubcategoryRecommendedPartWritePayload>;
}

export interface CatalogFixPlan {
  next: SubcategoryRecommendedPart[];
  patches: RecommendedPartPatch[];
  nameUpdates: number;
  orderUpdates: number;
  /** Nombres que no se pueden pasar a mayúsculas porque chocarían con otra parte de la misma subcategoría. */
  nameConflicts: string[];
}

/**
 * Mayúsculas en el nombre y orden 1…n sin repetir dentro de cada subcategoría.
 * El orden relativo se conserva (sort_order y, en empate, id).
 */
export function planCatalogFixes(rows: SubcategoryRecommendedPart[]): CatalogFixPlan {
  const blockedNameIds = new Set<number>();
  const nameConflicts: string[] = [];
  const byName = new Map<string, SubcategoryRecommendedPart[]>();
  for (const row of rows) {
    const key = `${row.subcategory}::${upperPartName(row.name)}`;
    const list = byName.get(key) ?? [];
    list.push(row);
    byName.set(key, list);
  }
  for (const group of byName.values()) {
    if (group.length < 2) continue;
    const needsRename = group.filter((row) => row.name !== upperPartName(row.name));
    if (!needsRename.length) continue;
    for (const row of needsRename) blockedNameIds.add(row.id);
    const label = group.map((row) => row.name).join('», «');
    nameConflicts.push(
      `«${label}» coinciden al pasarlos a mayúsculas en la misma subcategoría. Unifícalos a mano.`,
    );
  }

  const bySub = new Map<number, SubcategoryRecommendedPart[]>();
  for (const row of rows) {
    const list = bySub.get(row.subcategory) ?? [];
    list.push(row);
    bySub.set(row.subcategory, list);
  }

  const next: SubcategoryRecommendedPart[] = [];
  const patches: RecommendedPartPatch[] = [];
  let nameUpdates = 0;
  let orderUpdates = 0;

  for (const group of bySub.values()) {
    group.sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
    group.forEach((row, index) => {
      const name = blockedNameIds.has(row.id) ? row.name : upperPartName(row.name);
      const sort_order = index + 1;
      next.push({ ...row, name, sort_order });
      const body: Partial<SubcategoryRecommendedPartWritePayload> = {};
      if (name !== row.name) {
        body.name = name;
        nameUpdates += 1;
      }
      if (sort_order !== row.sort_order) {
        body.sort_order = sort_order;
        orderUpdates += 1;
      }
      if (body.name != null || body.sort_order != null) {
        patches.push({ id: row.id, body });
      }
    });
  }

  next.sort(
    (a, b) => a.subcategory - b.subcategory || a.sort_order - b.sort_order || a.id - b.id,
  );
  return { next, patches, nameUpdates, orderUpdates, nameConflicts };
}
