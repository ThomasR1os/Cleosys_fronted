import { HttpClient } from '@angular/common/http';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Component, OnInit, computed, effect, inject, signal } from '@angular/core';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { forkJoin, from, of, throwError } from 'rxjs';
import { catchError, concatMap, map, mergeMap, toArray } from 'rxjs';
import { environment } from '../../../../../environments/environment';
import { AuthService } from '../../../../core/services/auth.service';
import { formatHttpError } from '../../../../core/utils/api-errors.utils';
import { textMatchesLooseQuery } from '../../../../core/utils/text-search.utils';
import type { SubcategoryRecommendedPart } from '../../../servicios/models/servicios.models';
import { SubcategoryRecommendedPartService } from '../../../servicios/services/subcategory-recommended-part.service';
import {
  planCatalogFixes,
  upperPartName,
  type RecommendedPartPatch,
} from '../../../servicios/utils/recommended-parts.util';
import {
  downloadRecommendedPartsExcelTemplate,
  workbookWithUppercaseNames,
} from './recommended-parts-excel.util';

type CatalogRow = { id: number; name: string };
type SubcategoryRow = CatalogRow & { category: number };

interface PartGroup {
  id: number;
  label: string;
  rows: SubcategoryRecommendedPart[];
  total: number;
  hidden: number;
}

@Component({
  selector: 'app-recommended-parts-page',
  imports: [ReactiveFormsModule, RouterLink],
  templateUrl: './recommended-parts-page.component.html',
})
export class RecommendedPartsPageComponent implements OnInit {
  private readonly api = inject(SubcategoryRecommendedPartService);
  private readonly http = inject(HttpClient);
  private readonly fb = inject(FormBuilder);
  readonly auth = inject(AuthService);

  readonly items = signal<SubcategoryRecommendedPart[]>([]);
  readonly categories = signal<CatalogRow[]>([]);
  readonly subcategories = signal<SubcategoryRow[]>([]);

  readonly filterCategoryId = signal<number | null>(null);
  readonly filterSubcategoryId = signal<number | null>(null);
  readonly filterActiveOnly = signal(true);
  readonly searchQuery = signal('');
  readonly currentPage = signal(1);

  readonly loading = signal(false);
  readonly saving = signal(false);
  readonly orderBusy = signal(false);
  readonly importBusy = signal(false);
  readonly errorMessage = signal<string | null>(null);
  readonly modalErrorMessage = signal<string | null>(null);
  readonly importSummary = signal<string | null>(null);
  readonly normalizeSummary = signal<string | null>(null);
  readonly modalOpen = signal(false);
  readonly editingId = signal<number | null>(null);
  readonly dragOverId = signal<number | null>(null);

  private dragFrom: { subId: number; id: number } | null = null;

  readonly filterSubcategoryOptions = computed(() => {
    const catId = this.filterCategoryId();
    const subs = this.subcategories();
    if (catId == null) return subs;
    return subs.filter((s) => Number(s.category) === Number(catId));
  });

  readonly filteredItems = computed(() =>
    this.items()
      .filter((part) => this.rowMatchesFilters(part))
      .sort((a, b) => a.sort_order - b.sort_order || a.id - b.id),
  );

  readonly groups = computed((): PartGroup[] => {
    const visible = this.filteredItems();
    const all = this.items();
    const bySub = new Map<number, SubcategoryRecommendedPart[]>();
    for (const row of visible) {
      const list = bySub.get(row.subcategory) ?? [];
      list.push(row);
      bySub.set(row.subcategory, list);
    }
    return [...bySub.entries()]
      .map(([id, rows]) => {
        const total = all.filter((part) => part.subcategory === id).length;
        return {
          id,
          label: this.groupLabel(id),
          rows,
          total,
          hidden: Math.max(0, total - rows.length),
        };
      })
      .sort((a, b) => a.label.localeCompare(b.label, 'es'));
  });

  readonly totalPages = computed(() => Math.max(1, this.groups().length));

  /** Una subcategoría por página, en el orden del listado. */
  readonly currentGroup = computed(() => {
    const list = this.groups();
    if (!list.length) return null;
    const page = Math.min(Math.max(1, this.currentPage()), list.length);
    return list[page - 1] ?? null;
  });

  readonly rangeLabel = computed(() => {
    const total = this.groups().length;
    const group = this.currentGroup();
    if (!group || total === 0) return '0 subcategorías';
    const page = Math.min(this.currentPage(), total);
    const parts = group.rows.length;
    const partLabel = parts === 1 ? 'repuesto' : 'repuestos';
    return `Página ${page} de ${total}: ${group.label} · ${parts} ${partLabel}`;
  });

  readonly form = this.fb.nonNullable.group({
    id: this.fb.control<number | null>(null),
    subcategory: this.fb.control<number | null>(null, Validators.required),
    name: ['', Validators.required],
    description: [''],
    sort_order: this.fb.control<number | null>(1, [Validators.required, Validators.min(1)]),
    is_active: this.fb.nonNullable.control(true),
  });

  constructor() {
    effect(() => {
      const max = this.totalPages();
      if (this.currentPage() > max) this.currentPage.set(max);
    });
    this.form.controls.subcategory.valueChanges.pipe(takeUntilDestroyed()).subscribe((sub) => {
      if (!this.modalOpen() || this.editingId() != null) return;
      this.form.controls.sort_order.setValue(this.nextSortOrder(sub));
    });
  }

  ngOnInit(): void {
    this.loadCatalogs();
    this.reload();
  }

  private loadCatalogs(): void {
    forkJoin({
      categories: this.http.get<Record<string, unknown>[]>(`${environment.apiUrl}/categories/`),
      subcategories: this.http.get<Record<string, unknown>[]>(
        `${environment.apiUrl}/subcategories/`,
      ),
    }).subscribe({
      next: ({ categories, subcategories }) => {
        this.categories.set(
          categories.map((r) => ({
            id: Number(r['id']),
            name: String(r['name'] ?? r['id']),
          })),
        );
        const mapped: SubcategoryRow[] = [];
        for (const r of subcategories) {
          const cat = this.fk(r['category'] ?? r['category_id']);
          if (cat == null) continue;
          mapped.push({
            id: Number(r['id']),
            name: String(r['name'] ?? r['id']),
            category: cat,
          });
        }
        this.subcategories.set(mapped);
      },
      error: () => {
        this.showError('No se pudieron cargar categorías/subcategorías.', 'page');
      },
    });
  }

  private fk(v: unknown): number | null {
    if (v == null || v === '') return null;
    if (typeof v === 'number' && !Number.isNaN(v)) return v;
    if (typeof v === 'string') {
      const n = Number(v.trim());
      return Number.isNaN(n) ? null : n;
    }
    if (typeof v === 'object' && v !== null && 'id' in v) {
      const n = Number((v as { id: unknown }).id);
      return Number.isNaN(n) ? null : n;
    }
    return null;
  }

  subcategoryLabel(id: number): string {
    return this.subcategories().find((s) => s.id === id)?.name ?? String(id);
  }

  groupLabel(id: number): string {
    const sub = this.subcategories().find((s) => s.id === id);
    if (!sub) return this.subcategoryLabel(id);
    const cat = this.categories().find((c) => c.id === sub.category);
    return cat ? `${cat.name} · ${sub.name}` : sub.name;
  }

  setSearchQuery(v: string): void {
    this.searchQuery.set(v);
    this.currentPage.set(1);
  }

  setFilterCategory(value: string): void {
    const id = value === '' ? null : Number(value);
    this.filterCategoryId.set(id != null && !Number.isNaN(id) ? id : null);
    const subId = this.filterSubcategoryId();
    if (subId != null) {
      const ok = this.filterSubcategoryOptions().some((s) => s.id === subId);
      if (!ok) this.filterSubcategoryId.set(null);
    }
    this.currentPage.set(1);
  }

  setFilterSubcategory(value: string): void {
    const id = value === '' ? null : Number(value);
    this.filterSubcategoryId.set(id != null && !Number.isNaN(id) ? id : null);
    this.currentPage.set(1);
  }

  setFilterActiveOnly(checked: boolean): void {
    this.filterActiveOnly.set(checked);
    this.currentPage.set(1);
  }

  goPage(delta: number): void {
    const next = this.currentPage() + delta;
    this.currentPage.set(Math.min(this.totalPages(), Math.max(1, next)));
  }

  reload(): void {
    this.loading.set(true);
    this.clearErrors('page');
    this.api.list().subscribe({
      next: (rows) => this.normalizeExisting(rows),
      error: (err) => {
        this.loading.set(false);
        this.showError(err, 'page');
      },
    });
  }

  private normalizeExisting(rows: SubcategoryRecommendedPart[]): void {
    const plan = planCatalogFixes(rows);
    const canWrite = this.auth.canWriteRecommendedParts();
    if (!canWrite || plan.patches.length === 0) {
      this.items.set(canWrite ? plan.next : rows);
      this.loading.set(false);
      this.normalizeSummary.set(plan.nameConflicts.join(' ') || null);
      return;
    }
    this.applyPatches(plan.patches).subscribe({
      next: () => {
        this.items.set(plan.next);
        this.loading.set(false);
        const bits: string[] = [];
        if (plan.nameUpdates) {
          bits.push(
            plan.nameUpdates === 1
              ? '1 nombre pasó a mayúsculas'
              : `${plan.nameUpdates} nombres pasaron a mayúsculas`,
          );
        }
        if (plan.orderUpdates) {
          bits.push(
            plan.orderUpdates === 1
              ? '1 orden quedó único en su subcategoría'
              : `${plan.orderUpdates} órdenes quedaron únicos dentro de su subcategoría`,
          );
        }
        const conflict = plan.nameConflicts.join(' ');
        this.normalizeSummary.set([bits.join('. '), conflict].filter(Boolean).join(' ') || null);
      },
      error: (err) => {
        this.loading.set(false);
        this.items.set(rows);
        this.showError(err, 'page');
      },
    });
  }

  openNew(): void {
    if (!this.auth.canWriteRecommendedParts()) return;
    this.editingId.set(null);
    this.clearErrors('modal');
    const first = this.filterSubcategoryId() ?? this.subcategories()[0]?.id ?? null;
    this.form.reset({
      id: null,
      subcategory: first,
      name: '',
      description: '',
      sort_order: this.nextSortOrder(first),
      is_active: true,
    });
    this.modalOpen.set(true);
  }

  openEdit(row: SubcategoryRecommendedPart): void {
    if (!this.auth.canWriteRecommendedParts()) return;
    this.editingId.set(row.id);
    this.clearErrors('modal');
    this.form.patchValue({
      id: row.id,
      subcategory: row.subcategory,
      name: upperPartName(row.name),
      description: row.description ?? '',
      sort_order: row.sort_order,
      is_active: row.is_active,
    });
    this.modalOpen.set(true);
  }

  closeModal(): void {
    this.modalOpen.set(false);
    this.clearErrors('modal');
  }

  commitUpperName(): void {
    const current = this.form.controls.name.value;
    const next = upperPartName(current);
    if (current !== next) this.form.controls.name.setValue(next);
  }

  save(): void {
    if (!this.auth.canWriteRecommendedParts()) return;
    this.commitUpperName();
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      return;
    }
    const v = this.form.getRawValue();
    if (v.subcategory == null) {
      this.form.markAllAsTouched();
      return;
    }
    const editingId = this.editingId();
    const previous = editingId == null ? null : this.items().find((part) => part.id === editingId) ?? null;
    const siblings = this.sortedSub(v.subcategory).filter((part) => part.id !== editingId);
    let position = Number(v.sort_order);
    if (!Number.isFinite(position) || position < 1) position = siblings.length + 1;
    position = Math.min(Math.trunc(position), siblings.length + 1);
    const payload = {
      subcategory: v.subcategory,
      name: upperPartName(v.name),
      description: v.description.trim() || null,
      sort_order: position,
      is_active: v.is_active,
    };
    this.saving.set(true);
    this.clearErrors('modal');
    const req = editingId == null ? this.api.create(payload) : this.api.update(editingId, payload);
    req.subscribe({
      next: (saved) => {
        const ordered = [
          ...siblings.slice(0, position - 1),
          { ...saved, name: payload.name, sort_order: position },
          ...siblings.slice(position - 1),
        ];
        const oldSub =
          previous != null && previous.subcategory !== v.subcategory ? previous.subcategory : null;
        this.writeSequence(ordered)
          .pipe(
            concatMap(() => {
              if (oldSub == null) return of(undefined);
              const rest = this.items()
                .filter((part) => part.subcategory === oldSub)
                .sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
              return this.writeSequence(rest);
            }),
          )
          .subscribe({
            next: () => {
              this.saving.set(false);
              this.closeModal();
            },
            error: (err) => {
              this.saving.set(false);
              this.showError(err, 'modal');
            },
          });
      },
      error: (err) => {
        this.saving.set(false);
        this.showError(err, 'modal');
      },
    });
  }

  remove(row: SubcategoryRecommendedPart): void {
    if (!this.auth.canWriteRecommendedParts()) return;
    if (!window.confirm(`¿Eliminar la parte recomendada «${row.name}»?`)) return;
    this.clearErrors('page');
    this.api.delete(row.id).subscribe({
      next: () => {
        const rest = this.sortedSub(row.subcategory).filter((part) => part.id !== row.id);
        this.items.update((list) => list.filter((part) => part.id !== row.id));
        this.writeSequence(rest).subscribe({
          error: (err) => this.showError(err, 'page'),
        });
      },
      error: (err) => this.showError(err, 'page'),
    });
  }

  canMove(group: PartGroup, index: number, delta: -1 | 1): boolean {
    if (!this.auth.canWriteRecommendedParts() || this.orderBusy()) return false;
    const target = index + delta;
    return target >= 0 && target < group.rows.length;
  }

  moveStep(subId: number, id: number, delta: -1 | 1): void {
    if (!this.auth.canWriteRecommendedParts() || this.orderBusy()) return;
    const full = this.sortedSub(subId);
    const visible = full.filter((part) => this.rowMatchesFilters(part));
    const index = visible.findIndex((part) => part.id === id);
    const target = index + delta;
    if (index < 0 || target < 0 || target >= visible.length) return;
    const nextVisible = visible.slice();
    const [item] = nextVisible.splice(index, 1);
    nextVisible.splice(target, 0, item);
    this.applyVisibleOrder(full, nextVisible);
  }

  onDragStart(ev: DragEvent, subId: number, id: number): void {
    if (!this.auth.canWriteRecommendedParts() || this.orderBusy()) {
      ev.preventDefault();
      return;
    }
    this.dragFrom = { subId, id };
    ev.dataTransfer?.setData('text/plain', String(id));
    if (ev.dataTransfer) ev.dataTransfer.effectAllowed = 'move';
  }

  onDragOver(ev: DragEvent, subId: number, id: number): void {
    if (!this.dragFrom || this.dragFrom.subId !== subId || this.dragFrom.id === id) return;
    ev.preventDefault();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move';
    this.dragOverId.set(id);
  }

  onDrop(ev: DragEvent, subId: number, id: number): void {
    ev.preventDefault();
    const from = this.dragFrom;
    this.dragFrom = null;
    this.dragOverId.set(null);
    if (!from || from.subId !== subId || from.id === id || this.orderBusy()) return;
    const full = this.sortedSub(subId);
    const visible = full.filter((part) => this.rowMatchesFilters(part));
    const fromIndex = visible.findIndex((part) => part.id === from.id);
    const toIndex = visible.findIndex((part) => part.id === id);
    if (fromIndex < 0 || toIndex < 0) return;
    const nextVisible = visible.slice();
    const [item] = nextVisible.splice(fromIndex, 1);
    nextVisible.splice(toIndex, 0, item);
    this.applyVisibleOrder(full, nextVisible);
  }

  onDragEnd(): void {
    this.dragFrom = null;
    this.dragOverId.set(null);
  }

  downloadTemplate(): void {
    downloadRecommendedPartsExcelTemplate();
  }

  onExcelSelected(ev: Event): void {
    if (!this.auth.canWriteRecommendedParts()) return;
    const input = ev.target as HTMLInputElement;
    const file = input.files?.[0] ?? null;
    input.value = '';
    if (!file) return;
    this.importBusy.set(true);
    this.importSummary.set(null);
    this.clearErrors('page');
    void workbookWithUppercaseNames(file)
      .then((normalized) => {
        this.api.importExcel(normalized).subscribe({
          next: (res) => {
            this.importBusy.set(false);
            const created = res.created ?? 0;
            const updated = res.updated ?? 0;
            const failed = res.failed ?? 0;
            this.importSummary.set(
              (res.detail?.trim() ||
                `Importación: ${created} altas, ${updated} actualizaciones` +
                  (failed ? `, ${failed} con error` : '') +
                  '.') + ' Los nombres se enviaron en mayúsculas.',
            );
            this.reload();
          },
          error: (err) => {
            this.importBusy.set(false);
            this.showError(err, 'page');
          },
        });
      })
      .catch(() => {
        this.importBusy.set(false);
        this.showError('No se pudo leer el Excel para pasar los nombres a mayúsculas.', 'page');
      });
  }

  private nextSortOrder(subcategoryId: number | null): number {
    if (subcategoryId == null) return 1;
    return this.items().filter((part) => part.subcategory === subcategoryId).length + 1;
  }

  private sortedSub(subcategoryId: number): SubcategoryRecommendedPart[] {
    return this.items()
      .filter((part) => part.subcategory === subcategoryId)
      .sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
  }

  private rowMatchesFilters(part: SubcategoryRecommendedPart): boolean {
    const subId = this.filterSubcategoryId();
    const catId = this.filterCategoryId();
    const activeOnly = this.filterActiveOnly();
    const query = this.searchQuery();
    if (subId != null && part.subcategory !== subId) return false;
    if (catId != null) {
      const sub = this.subcategories().find((row) => row.id === part.subcategory);
      if (!sub || Number(sub.category) !== Number(catId)) return false;
    }
    if (activeOnly && !part.is_active) return false;
    if (!query.trim()) return true;
    const blob = [
      String(part.id),
      part.name,
      part.description ?? '',
      part.subcategory_name ?? '',
      this.subcategoryLabel(part.subcategory),
      String(part.subcategory),
    ].join(' ');
    return textMatchesLooseQuery(blob, query);
  }

  /** Mantiene las partes ocultas por el filtro en su sitio y reordena solo las visibles. */
  private applyVisibleOrder(
    full: SubcategoryRecommendedPart[],
    nextVisible: SubcategoryRecommendedPart[],
  ): void {
    const visibleIds = new Set(nextVisible.map((part) => part.id));
    let cursor = 0;
    const stitched = full.map((part) =>
      visibleIds.has(part.id) ? nextVisible[cursor++] : part,
    );
    this.orderBusy.set(true);
    this.writeSequence(stitched).subscribe({
      next: () => this.orderBusy.set(false),
      error: (err) => {
        this.orderBusy.set(false);
        this.showError(err, 'page');
      },
    });
  }

  /** Reescribe el orden 1…n de una subcategoría y persiste solo lo que cambió. */
  private writeSequence(ordered: SubcategoryRecommendedPart[]) {
    const subcategoryId = ordered[0]?.subcategory;
    if (subcategoryId == null) return of(undefined);
    const previous = this.items();
    const renumbered = ordered.map((part, index) => ({ ...part, sort_order: index + 1 }));
    const placed = new Set(renumbered.map((part) => part.id));
    const next = [
      ...previous.filter((part) => part.subcategory !== subcategoryId && !placed.has(part.id)),
      ...renumbered,
    ];
    const changed = renumbered.filter((part) => {
      const old = previous.find((row) => row.id === part.id);
      return old != null && old.sort_order !== part.sort_order;
    });
    this.items.set(next);
    if (!changed.length) return of(undefined);
    return this.applyPatches(changed.map((part) => ({ id: part.id, body: { sort_order: part.sort_order } }))).pipe(
      map(() => undefined),
      catchError((err) => {
        this.items.set(previous);
        return throwError(() => err);
      }),
    );
  }

  private applyPatches(patches: RecommendedPartPatch[]) {
    return from(patches).pipe(
      mergeMap((patch) => this.api.update(patch.id, patch.body), 5),
      toArray(),
    );
  }

  private showError(err: unknown, where: 'page' | 'modal' | 'auto' = 'auto'): void {
    const msg = typeof err === 'string' ? err : formatHttpError(err);
    const scope = where === 'auto' ? (this.modalOpen() ? 'modal' : 'page') : where;
    if (scope === 'modal') {
      this.modalErrorMessage.set(msg);
    } else {
      this.errorMessage.set(msg);
    }
  }

  private clearErrors(where: 'page' | 'modal' | 'all' = 'all'): void {
    if (where === 'page' || where === 'all') this.errorMessage.set(null);
    if (where === 'modal' || where === 'all') this.modalErrorMessage.set(null);
  }
}
