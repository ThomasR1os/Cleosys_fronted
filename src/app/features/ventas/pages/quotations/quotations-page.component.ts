import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Component, DestroyRef, OnInit, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { jsPDF } from 'jspdf';
import { PDFDocument } from 'pdf-lib';
import autoTable from 'jspdf-autotable';
import type { RowInput } from 'jspdf-autotable';
import type { Row as AutoTableRow } from 'jspdf-autotable';
import {
  FormBuilder,
  ReactiveFormsModule,
  Validators,
} from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { textMatchesLooseQuery } from '../../../../core/utils/text-search.utils';
import {
  Observable,
  catchError,
  concatMap,
  debounceTime,
  distinctUntilChanged,
  firstValueFrom,
  forkJoin,
  from,
  of,
} from 'rxjs';
import { map, switchMap, toArray } from 'rxjs/operators';
import type { AdminUser, Company, CompanyBranding, UserRole } from '../../../admin/models/admin-users.models';
import { AdminUserService } from '../../../admin/services/admin-user.service';
import { CompanyService } from '../../../admin/services/company.service';
import {
  brandingToPdfTheme,
  DEFAULT_COMPANY_BRANDING,
  type PdfQuotationTheme,
} from '../../../admin/utils/company-branding.utils';
import { ShortDateTimePipe } from '../../../../core/pipes/short-datetime.pipe';
import { AuthService } from '../../../../core/services/auth.service';
import { ProductImageService } from '../../../almacen/services/product-image.service';
import { ProductService } from '../../../almacen/services/product.service';
import type { Product } from '../../../almacen/models/almacen.models';
import type {
  ClientContactRow,
  ClientRow,
  PaymentMethodRow,
  QuotationClientContactDetail,
  QuotationMoney,
  QuotationProductRow,
  QuotationRow,
  QuotationStatus,
  QuotationType,
  RentalUnit,
} from '../../models/ventas.models';
import { ClientContactService } from '../../services/client-contact.service';
import { ClientService } from '../../services/client.service';
import { PaymentMethodService } from '../../services/payment-method.service';
import { QuotationProductService } from '../../services/quotation-product.service';
import { ProformaRequestService } from '../../services/proforma-request.service';
import { QuotationService } from '../../services/quotation.service';
import {
  SaleApprovalService,
  type SaleApprovalContext,
  type SaleApprovalResult,
} from '../../services/sale-approval.service';
import { approvalChoicesError, soldItemsPayload, type ApprovalChoice } from '../../utils/sale-approval';
import { SaleApprovalLinesComponent } from '../proforma-requests/sale-approval-lines.component';
import { LogisticsOrderService } from '../../../logistica/services/logistics-order.service';
import { ProductSupplierService } from '../../../logistica/services/product-supplier.service';
import { logisticsOrderIdByQuotation } from '../../../logistica/models/logistics-order.models';

/** Máximo de filas en desplegables buscables (rendimiento con catálogos grandes). */
const PICKER_PAGE = 100;

const DEFAULT_QUOTATION_CONDITIONS = `• La instalación es por cuenta del cliente.
• La descarga del equipo corre por cuenta del cliente.
• Incluye arranque inicial en nuestros talleres de Lima.
• Atención Post venta, para manttos., reparación y suministro de repuestos.
• Le brindamos asistencia técnica en nuestros talleres con personal calificado.
• Incluye el traslado del equipo hasta sus instalaciones dentro de Lima Metropolitana`;

/** Compresores del Perú (empresa id 1): anexo fijo al final del PDF de cotización. */
const COMPRESORES_COMPANY_ID = 1;
const COMPRESORES_APPEND_CONDITIONS_PDF_URL = '/branding/condiciones-comerciales-2026.pdf';

/** Plazo de entrega destacado bajo el ítem (negrita) en el PDF de Compresores del Perú. */
const PDF_DELIVERY_EMPHASIS_FONT_SIZE = 7.6;
const PDF_DELIVERY_EMPHASIS_LINE_H = 3.6;

/** Espacio libre mínimo (mm) para abrir una sección sin dejar el título huérfano al pie. */
const COMPRESORES_SECTION_MIN_TECH_MM = 72;
const COMPRESORES_SECTION_MIN_CONDICIONES_MM = 60;

/** Línea pendiente antes de existir la cotización (POST cotización → POST líneas). */
interface DraftQuotationLine {
  tempId: string;
  product: number;
  cant: number;
  product_price: number;
  line_sku: string;
  line_description: string;
  line_datasheet: string;
  delivery_time: string;
  line_warranty: string;
}

@Component({
  selector: 'app-quotations-page',
  imports: [ReactiveFormsModule, RouterLink, ShortDateTimePipe, SaleApprovalLinesComponent],
  templateUrl: './quotations-page.component.html',
})
export class QuotationsPageComponent implements OnInit {
  private readonly destroyRef = inject(DestroyRef);
  private readonly http = inject(HttpClient);
  private readonly quotationsApi = inject(QuotationService);
  private readonly qpApi = inject(QuotationProductService);
  private readonly clientsApi = inject(ClientService);
  private readonly clientContactsApi = inject(ClientContactService);
  private readonly adminUsersApi = inject(AdminUserService);
  private readonly companyApi = inject(CompanyService);
  private readonly payApi = inject(PaymentMethodService);
  private readonly productService = inject(ProductService);
  private readonly productSuppliersApi = inject(ProductSupplierService);
  private readonly productImageApi = inject(ProductImageService);
  private readonly fb = inject(FormBuilder);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly proformaRequestsApi = inject(ProformaRequestService);
  private readonly saleApproval = inject(SaleApprovalService);
  private readonly logisticsOrdersApi = inject(LogisticsOrderService);
  readonly auth = inject(AuthService);

  readonly quotations = signal<QuotationRow[]>([]);
  /** Cotización aprobada → orden interna, cuando el GET de la cotización no trae el id. */
  readonly logisticsOrderByQuotation = signal<Record<number, number>>({});

  readonly approvalOpen = signal(false);
  readonly approvalQuotationId = signal<number | null>(null);
  readonly approvalChoices = signal<ApprovalChoice[]>([]);
  readonly approvalContext = signal<SaleApprovalContext | null>(null);
  readonly approvalLoading = signal(false);
  readonly approvalBusy = signal(false);
  readonly approvalError = signal<string | null>(null);
  readonly approvalResult = signal<SaleApprovalResult | null>(null);

  /** Búsqueda en listado (correlativo, cliente, asesor, estado, etc.). */
  readonly listSearchQuery = signal('');
  /** null = todos los asesores. */
  readonly filterSellerUserId = signal<number | null>(null);
  readonly filterStatus = signal<'ALL' | QuotationStatus>('ALL');
  readonly filterQuotationType = signal<'ALL' | QuotationType>('ALL');
  readonly filterMoney = signal<'ALL' | QuotationMoney>('ALL');

  readonly filteredQuotations = computed(() => {
    let rows = this.quotations();
    const sellerId = this.filterSellerUserId();
    if (sellerId != null) rows = rows.filter((r) => r.user === sellerId);
    const st = this.filterStatus();
    if (st !== 'ALL') rows = rows.filter((r) => r.status === st);
    const qt = this.filterQuotationType();
    if (qt !== 'ALL') rows = rows.filter((r) => r.quotation_type === qt);
    const mo = this.filterMoney();
    if (mo !== 'ALL') rows = rows.filter((r) => r.money === mo);
    const raw = this.listSearchQuery().trim();
    if (raw) {
      rows = rows.filter((r) => {
        const cat = this.salesUsersCatalog().find((x) => x.id === r.user);
        const haystack = [
          r.correlativo,
          String(r.id),
          this.clientName(r.client),
          this.quotationClientContactDisplayName(r),
          r.status,
          r.quotation_type,
          r.money,
          this.asesorDisplayFromRow(r),
          r.user_detail?.nombre ?? '',
          r.user_detail?.username ?? '',
          r.user_detail?.first_name ?? '',
          r.user_detail?.last_name ?? '',
          cat?.username ?? '',
          this.formatDate(r.creation_date),
        ].join(' ');
        return textMatchesLooseQuery(haystack, raw);
      });
    }
    return rows;
  });

  /** Asesores que aparecen en el listado cargado (para el filtro por usuario). */
  readonly quotationSellerFilterOptions = computed(() => {
    const quotes = this.quotations();
    const ids = [...new Set(quotes.map((q) => q.user))].filter((id) => id > 0);
    const labelById = new Map<number, string>();
    for (const q of quotes) {
      if (q.user > 0 && !labelById.has(q.user)) {
        labelById.set(q.user, this.asesorDisplayFromRow(q));
      }
    }
    ids.sort((a, b) =>
      (labelById.get(a) ?? '').localeCompare(labelById.get(b) ?? '', 'es', { sensitivity: 'base' }),
    );
    return ids.map((id) => ({ id, label: labelById.get(id) ?? this.asesorNombreApellidosById(id) }));
  });

  readonly hasActiveListFilters = computed(() => {
    return (
      this.listSearchQuery().trim() !== '' ||
      this.filterSellerUserId() != null ||
      this.filterStatus() !== 'ALL' ||
      this.filterQuotationType() !== 'ALL' ||
      this.filterMoney() !== 'ALL'
    );
  });

  /** Página actual (0-based) en el listado de cotizaciones. */
  readonly pageIndex = signal(0);
  /** Filas por página en el listado. */
  readonly pageSize = signal(10);
  readonly pageSizeOptions = [10, 25, 50] as const;

  readonly totalCount = computed(() => this.filteredQuotations().length);
  readonly totalPages = computed(() => {
    const n = this.totalCount();
    const ps = this.pageSize();
    if (n === 0) return 0;
    return Math.ceil(n / ps);
  });
  readonly pagedQuotations = computed(() => {
    const all = this.filteredQuotations();
    const ps = this.pageSize();
    const start = this.pageIndex() * ps;
    return all.slice(start, start + ps);
  });
  readonly rangeStart = computed(() => {
    const n = this.totalCount();
    if (n === 0) return 0;
    return this.pageIndex() * this.pageSize() + 1;
  });
  readonly rangeEnd = computed(() => {
    const n = this.totalCount();
    if (n === 0) return 0;
    return Math.min((this.pageIndex() + 1) * this.pageSize(), n);
  });

  readonly qpItems = signal<QuotationProductRow[]>([]);
  /** Cotizaciones cuyas líneas ya se pidieron. El listado no espera el catálogo completo. */
  private readonly quotationLinesReady = new Set<number>();
  readonly clients = signal<ClientRow[]>([]);
  readonly paymentMethods = signal<PaymentMethodRow[]>([]);
  /** Catálogo completo de productos (carga diferida para líneas). */
  readonly productsCatalog = signal<Product[]>([]);
  readonly productsCatalogLoading = signal(false);
  readonly clientsLoading = signal(false);

  readonly loading = signal(false);
  readonly saving = signal(false);
  readonly savingLine = signal(false);
  /** Generación/descarga del PDF de cotización en curso. */
  readonly pdfBusy = signal(false);
  readonly errorMessage = signal<string | null>(null);
  readonly modalOpen = signal(false);
  readonly editingQuotationId = signal<number | null>(null);
  /** Edición de línea existente (servidor). */
  readonly editingLineId = signal<number | null>(null);
  /** Solo lectura (ej. ver líneas sin permiso de edición). */
  readonly quotationModalReadonly = signal(false);

  /** Modal enviar cotización por correo. */
  readonly sendEmailOpen = signal(false);
  readonly sendEmailBusy = signal(false);
  readonly sendEmailError = signal<string | null>(null);
  readonly sendEmailSuccess = signal<string | null>(null);
  readonly sendEmailQuotation = signal<QuotationRow | null>(null);

  readonly sendEmailForm = this.fb.nonNullable.group({
    to: ['', Validators.required],
    cc: [''],
    subject: [''],
    message: [''],
  });

  /** Líneas de una cotización nueva (aún sin `id`). */
  readonly draftLines = signal<DraftQuotationLine[]>([]);
  readonly lineEditorMode = signal<'idle' | 'new' | 'edit'>('idle');
  readonly editingDraftTempId = signal<string | null>(null);
  /** Si se creó cotización desde flujo «Generar cotización» en solicitud de proforma. */
  readonly pendingProformaRequestId = signal<number | null>(null);

  readonly clientPickerOpen = signal(false);
  readonly productPickerOpen = signal(false);
  readonly clientSearchQuery = signal('');
  readonly productSearchQuery = signal('');
  readonly sellerSearchQuery = signal('');
  readonly sellerPickerOpen = signal(false);
  /** Usuarios rol VENTAS (cuenta admin). */
  readonly salesUsersCatalog = signal<AdminUser[]>([]);
  readonly salesUsersLoading = signal(false);
  /** Contactos del cliente del modal (selector «Atención» + filtro vendedores admin). */
  readonly quotationClientContacts = signal<ClientContactRow[]>([]);
  /** Contactos del cliente seleccionado (para filtrar vendedores). */
  readonly sellerContactsLoading = signal(false);
  /** Hay al menos un contacto para el cliente (GET contactos). */
  readonly sellerHasContacts = signal(false);
  /** IDs de vendedor asignados en contactos (`user` / `owner`). */
  readonly sellerEligibleIdsFromContacts = signal<Set<number>>(new Set());

  readonly filteredClients = computed(() => {
    const q = this.clientSearchQuery().trim().toLowerCase();
    const all = this.clients();
    const list = !q
      ? all
      : all.filter(
          (c) =>
            c.name.toLowerCase().includes(q) ||
            (c.ruc && c.ruc.toLowerCase().includes(q)) ||
            String(c.id).includes(q),
        );
    return list.slice(0, PICKER_PAGE);
  });

  readonly filteredProducts = computed(() => {
    const raw = this.productSearchQuery();
    const all = this.productsCatalog();
    const list = !raw.trim()
      ? all
      : all.filter(
          (p) =>
            textMatchesLooseQuery(`${p.sku} ${p.description}`, raw) ||
            String(p.id).includes(raw.trim()),
        );
    return list.slice(0, PICKER_PAGE);
  });

  /**
   * Vendedores elegibles (sin filtro de texto).
   * Sin contactos en el cliente: usuarios activos con rol VENTAS.
   * Con contactos y vendedores asignados: esos usuarios (aunque el rol no sea VENTAS).
   * Con contactos pero sin vendedor en ninguno: lista vacía.
   */
  readonly eligibleSalesUsers = computed(() => {
    if (this.sellerContactsLoading()) return [];
    const catalog = this.salesUsersCatalog();
    const hasContacts = this.sellerHasContacts();
    const fromContacts = this.sellerEligibleIdsFromContacts();
    if (!hasContacts) {
      return catalog.filter((u) => u.is_active && u.profile?.role === 'VENTAS');
    }
    if (fromContacts.size === 0) return [];
    return catalog.filter((u) => u.is_active && fromContacts.has(u.id));
  });

  /** Lista acotada para el desplegable (búsqueda + tope de filas). */
  readonly sellersForPicker = computed(() => {
    const q = this.sellerSearchQuery().trim().toLowerCase();
    const list = this.eligibleSalesUsers();
    if (!q) return list.slice(0, PICKER_PAGE);
    return list
      .filter((u) => {
        const full = `${u.first_name} ${u.last_name}`.trim().toLowerCase();
        return (
          u.username.toLowerCase().includes(q) ||
          full.includes(q) ||
          String(u.id).includes(q) ||
          (u.email && u.email.toLowerCase().includes(q))
        );
      })
      .slice(0, PICKER_PAGE);
  });

  readonly myUserId = computed(() => this.auth.me()?.user?.id ?? null);

  /** Producto actualmente seleccionado en el editor de línea (para mostrar precios de alquiler, etc.). */
  readonly selectedLineProduct = computed<Product | null>(() => {
    const pid = this.lineForm.controls.product.value;
    if (!pid || pid <= 0) return null;
    return this.productsCatalog().find((p) => p.id === pid) ?? null;
  });

  readonly typeOpts: { value: QuotationType; label: string }[] = [
    { value: 'VENTA', label: 'Venta' },
    { value: 'ALQUILER', label: 'Alquiler' },
    { value: 'SERVICIO', label: 'Servicio' },
  ];
  readonly moneyOpts = [
    { value: 'USD' as const, label: 'USD — dólares (precios catálogo)' },
    { value: 'PEN' as const, label: 'PEN — soles (indique tipo de cambio)' },
  ];
  readonly statusOpts: { value: QuotationStatus; label: string }[] = [
    { value: 'PENDIENTE', label: 'Pendiente' },
    { value: 'APROBADA', label: 'Aprobada' },
    { value: 'RECHAZADA', label: 'Rechazada' },
  ];
  readonly rentalUnitOpts: { value: RentalUnit; label: string }[] = [
    { value: 'DIAS', label: 'Días' },
    { value: 'MES', label: 'Mes' },
  ];

  readonly lineForm = this.fb.nonNullable.group({
    id: this.fb.control<number | null>(null),
    product: this.fb.nonNullable.control<number>(0, Validators.required),
    cant: this.fb.nonNullable.control<number>(1, [Validators.required, Validators.min(1)]),
    product_price: this.fb.nonNullable.control<number>(0, [Validators.required, Validators.min(0)]),
    line_sku: [''],
    line_description: [''],
    line_datasheet: [''],
    delivery_time: [''],
    line_warranty: [''],
  });

  /**
   * Moneda en la que están expresados los `product_price` de líneas en pantalla
   * (catálogo en USD; al pasar a PEN se multiplican por el tipo de cambio).
   */
  private linePricesCurrency: 'PEN' | 'USD' = 'USD';
  /** Última moneda de cabecera ya alineada con `linePricesCurrency` (evita conversiones duplicadas). */
  private prevMoneyForLines: 'PEN' | 'USD' = 'USD';

  readonly form = this.fb.nonNullable.group({
    id: this.fb.control<number | null>(null),
    quotation_type: this.fb.nonNullable.control<QuotationType>('VENTA', Validators.required),
    money: this.fb.nonNullable.control<'PEN' | 'USD'>('USD', Validators.required),
    /** Obligatorio si moneda = PEN (precios de catálogo en USD). */
    exchangeRate: this.fb.control<number | null>(null),
    /** Obligatorio si quotation_type = ALQUILER. */
    rental_unit: this.fb.control<RentalUnit | null>(null),
    /** Obligatorio (>=1) si quotation_type = ALQUILER. */
    rental_quantity: this.fb.control<number | null>(null),
    status: this.fb.nonNullable.control<QuotationStatus>('PENDIENTE', Validators.required),
    client: this.fb.nonNullable.control<number>(0, Validators.required),
    /** Contacto del cliente (opcional); validación en API. */
    client_contact: this.fb.control<number | null>(null),
    user: this.fb.control<number | null>(null),
    /** Porcentaje 0–100; el importe enviado al API se calcula sobre el subtotal de líneas. */
    discountPercent: this.fb.nonNullable.control<number>(0, [
      Validators.required,
      Validators.min(0),
      Validators.max(100),
    ]),
    delivery_time: this.fb.nonNullable.control<string>(''),
    conditions: ['', Validators.required],
    payment_methods: this.fb.nonNullable.control<number>(0, Validators.required),
    works: [''],
    see_sku: this.fb.nonNullable.control<boolean>(false),
    lineEdit: this.lineForm,
  });

  ngOnInit(): void {
    this.lineForm.disable({ emitEvent: false });
    this.syncExchangeRateValidators(this.form.controls.money.value);
    this.syncRentalValidators(this.form.controls.quotation_type.value);
    this.syncDeliveryValidators(this.form.controls.quotation_type.value);
    this.prevMoneyForLines = this.form.controls.money.value;
    this.linePricesCurrency = this.form.controls.money.value;

    this.form.controls.money.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((m) => {
        const rateSnapshot = this.form.controls.exchangeRate.value;
        const prev = this.prevMoneyForLines;
        if (prev === m) {
          this.syncExchangeRateValidators(m);
          return;
        }
        const proceed = this.onFormMoneyChanged(prev, m, rateSnapshot);
        this.syncExchangeRateValidators(m);
        if (proceed) {
          this.prevMoneyForLines = m;
        }
      });

    this.form.controls.exchangeRate.valueChanges
      .pipe(debounceTime(350), distinctUntilChanged(), takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.tryApplyUsdToPenWhenRateFilled());

    this.form.controls.quotation_type.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((qt) => {
        this.syncRentalValidators(qt);
        this.syncDeliveryValidators(qt);
        if (qt === 'ALQUILER') {
          // Al cambiar a ALQUILER (acción manual del usuario), sembrar la condición por defecto
          // de "no incluye operador". Si después pulsa "Usar alquiler con operador", se reemplaza.
          this.syncRentalOperatorCondition('without');
        } else {
          this.clearRentalOperatorConditions();
        }
      });

    this.form.controls.rental_unit.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((unit) => {
        if (this.form.controls.quotation_type.value !== 'ALQUILER') return;
        this.applyRentalQuantityForUnit(unit);
      });

    this.reload();
    this.adminUsersApi.list().subscribe({
      next: (users) => this.mergeSalesUsersIntoCatalog(users),
      error: () => {},
    });
  }

  /** Une usuarios al catálogo sin borrar filas ya cargadas (p. ej. hydrate por id). */
  private mergeSalesUsersIntoCatalog(users: AdminUser[]): void {
    const map = new Map(this.salesUsersCatalog().map((u) => [u.id, u] as const));
    for (const u of users) map.set(u.id, u);
    this.salesUsersCatalog.set([...map.values()].sort((a, b) => a.id - b.id));
  }

  onListSearchInput(ev: Event): void {
    this.listSearchQuery.set((ev.target as HTMLInputElement).value);
    this.resetListPagingAfterFilter();
  }

  onFilterSellerChange(ev: Event): void {
    const v = (ev.target as HTMLSelectElement).value;
    this.filterSellerUserId.set(v === '' ? null : Number(v));
    this.resetListPagingAfterFilter();
  }

  onFilterStatusChange(ev: Event): void {
    const v = (ev.target as HTMLSelectElement).value;
    this.filterStatus.set(v === 'ALL' ? 'ALL' : (v as QuotationStatus));
    this.resetListPagingAfterFilter();
  }

  onFilterQuotationTypeChange(ev: Event): void {
    const v = (ev.target as HTMLSelectElement).value;
    this.filterQuotationType.set(v === 'ALL' ? 'ALL' : (v as QuotationType));
    this.resetListPagingAfterFilter();
  }

  onFilterMoneyChange(ev: Event): void {
    const v = (ev.target as HTMLSelectElement).value;
    this.filterMoney.set(v === 'ALL' ? 'ALL' : (v as QuotationMoney));
    this.resetListPagingAfterFilter();
  }

  clearListFilters(): void {
    this.listSearchQuery.set('');
    this.filterSellerUserId.set(null);
    this.filterStatus.set('ALL');
    this.filterQuotationType.set('ALL');
    this.filterMoney.set('ALL');
    this.resetListPagingAfterFilter();
  }

  private resetListPagingAfterFilter(): void {
    this.pageIndex.set(0);
    this.clampQuotationPageIndex();
  }

  /** PEN: tipo de cambio obligatorio; USD: se limpia. */
  private syncExchangeRateValidators(money: 'PEN' | 'USD' | null | undefined): void {
    const ex = this.form.controls.exchangeRate;
    if (money === 'PEN') {
      ex.setValidators([Validators.required, Validators.min(0.0000001)]);
    } else {
      ex.clearValidators();
      ex.setValue(null, { emitEvent: false });
    }
    ex.updateValueAndValidity({ emitEvent: false });
  }

  /**
   * ALQUILER: modalidad (`rental_unit`) y cantidad (`rental_quantity`) obligatorias.
   * Por defecto se entra en `MES` con cantidad = 1 (alquiler mensual); si se cambia a `DIAS`,
   * la cantidad sigue siendo obligatoria y editable.
   * VENTA/SERVICIO: se limpian (el backend también nulifica, pero lo reflejamos en UI).
   */
  private syncRentalValidators(qType: QuotationType | null | undefined): void {
    const u = this.form.controls.rental_unit;
    const q = this.form.controls.rental_quantity;
    if (qType === 'ALQUILER') {
      u.setValidators([Validators.required]);
      q.setValidators([Validators.required, Validators.min(1)]);
      if (u.value == null) u.setValue('MES', { emitEvent: false });
      this.applyRentalQuantityForUnit(u.value, { emitEvent: false });
    } else {
      u.clearValidators();
      q.clearValidators();
      u.setValue(null, { emitEvent: false });
      q.setValue(null, { emitEvent: false });
    }
    u.updateValueAndValidity({ emitEvent: false });
    q.updateValueAndValidity({ emitEvent: false });
  }

  /**
   * Mensual: cantidad siempre 1 (campo oculto). Días: si no hay cantidad válida, se siembra en 1
   * para que el formulario quede válido al cambiar la modalidad.
   */
  private applyRentalQuantityForUnit(
    unit: RentalUnit | null | undefined,
    opts: { emitEvent: boolean } = { emitEvent: false },
  ): void {
    const q = this.form.controls.rental_quantity;
    if (unit === 'MES') {
      q.setValue(1, opts);
    } else if (unit === 'DIAS') {
      const cur = Number(q.value ?? 0);
      if (!Number.isFinite(cur) || cur < 1) q.setValue(1, opts);
    }
  }

  private round2(n: number): number {
    return Math.round(n * 100) / 100;
  }

  isRentalQuotationType(): boolean {
    return this.form.controls.quotation_type.value === 'ALQUILER';
  }

  isServiceQuotationType(): boolean {
    return this.form.controls.quotation_type.value === 'SERVICIO';
  }

  /** VENTA, ALQUILER y SERVICIO: plazo de entrega por línea de producto. */
  showLineDeliveryColumn(): boolean {
    const qt = this.form.controls.quotation_type.value;
    return qt === 'VENTA' || qt === 'ALQUILER' || qt === 'SERVICIO';
  }

  /** Columnas dinámicas de la tabla de líneas (sin contar acciones). */
  lineTableColspan(): number {
    let n = 5;
    if (this.showLineDeliveryColumn()) n += 1;
    n += 1;
    return n;
  }

  /** PDF: cotización de servicios — sin imágenes ni fichas; 1.ª hoja = precios + trabajos. */
  private isServiceQuotationPdf(row: QuotationRow): boolean {
    return row.quotation_type === 'SERVICIO';
  }

  private productWarrantyFromCatalog(p: Product | undefined): string {
    return (p?.warranty ?? p?.warrannty)?.trim() ?? '';
  }

  private syncDeliveryValidators(qt: QuotationType): void {
    const headerCtrl = this.form.controls.delivery_time;
    headerCtrl.clearValidators();
    headerCtrl.setValue('', { emitEvent: false });
    headerCtrl.updateValueAndValidity({ emitEvent: false });

    const lineCtrl = this.lineForm.controls.delivery_time;
    if (qt === 'VENTA' || qt === 'ALQUILER' || qt === 'SERVICIO') {
      lineCtrl.setValidators([Validators.required, Validators.pattern(/\S/)]);
    } else {
      lineCtrl.clearValidators();
      lineCtrl.setValue('', { emitEvent: false });
    }
    lineCtrl.updateValueAndValidity({ emitEvent: false });
  }

  rentalPriceLabel(p: Product | null | undefined, mode: 'without' | 'with'): string {
    if (!p) return '—';
    const raw =
      mode === 'without' ? p.rental_price_without_operator : p.rental_price_with_operator;
    const n = Number(raw ?? 0);
    if (!Number.isFinite(n) || n <= 0) return '-';
    return this.formatMoney(this.unitPriceForCurrentMoney(n));
  }

  /** Catálogo de productos viene en USD; si la cotización está en PEN, se convierte con el TC del formulario. */
  private unitPriceForCurrentMoney(catalogUsd: number): number {
    let unit = Number(catalogUsd ?? 0);
    if (!Number.isFinite(unit) || unit < 0) unit = 0;
    if (this.form.controls.money.value !== 'PEN') return unit;
    const r = Number(this.form.controls.exchangeRate.value);
    if (Number.isFinite(r) && r > 0) return this.round2(unit * r);
    return unit;
  }

  private productBaseUnitPriceUsdForQuotationType(p: Product): number {
    const qType = this.form.controls.quotation_type.value;
    if (qType === 'ALQUILER') {
      return Number(p.rental_price_without_operator ?? 0) || 0;
    }
    return Number(p.price ?? 0) || 0;
  }

  /** Frase canónica de "incluye operador" para condiciones (alquiler con operador). */
  private static readonly RENTAL_OPERATOR_WITH_LINE = '• Incluye operador.';
  /** Frase canónica de "no incluye operador" para condiciones (alquiler sin operador). */
  private static readonly RENTAL_OPERATOR_WITHOUT_LINE = '• Alquiler no incluye operador.';

  setLinePriceFromRental(mode: 'without' | 'with'): void {
    if (!this.isRentalQuotationType()) return;
    const pid = this.lineForm.controls.product.value;
    const p = this.productsCatalog().find((x) => x.id === pid);
    if (!p) return;
    const raw =
      mode === 'without' ? Number(p.rental_price_without_operator ?? 0) : Number(p.rental_price_with_operator ?? 0);
    const unit = this.unitPriceForCurrentMoney(raw || 0);
    this.lineForm.patchValue({ product_price: unit }, { emitEvent: false });
    this.syncRentalOperatorCondition(mode);
  }

  /**
   * Inserta (o reemplaza) en `conditions` la línea de operador correspondiente al modo elegido,
   * removiendo la variante opuesta para que nunca aparezcan ambas a la vez.
   * No toca el resto del texto introducido por el usuario.
   */
  private syncRentalOperatorCondition(mode: 'with' | 'without'): void {
    if (this.quotationModalReadonly()) return;
    const target =
      mode === 'with'
        ? QuotationsPageComponent.RENTAL_OPERATOR_WITH_LINE
        : QuotationsPageComponent.RENTAL_OPERATOR_WITHOUT_LINE;
    const other =
      mode === 'with'
        ? QuotationsPageComponent.RENTAL_OPERATOR_WITHOUT_LINE
        : QuotationsPageComponent.RENTAL_OPERATOR_WITH_LINE;

    const current = (this.form.controls.conditions.value ?? '').toString();
    const lines = current.split(/\r?\n/);
    const filtered = lines.filter((l) => l.trim() !== other && l.trim() !== target);
    const trimmedTail = filtered.join('\n').replace(/\s+$/, '');
    const next = trimmedTail ? `${trimmedTail}\n${target}` : target;
    this.form.controls.conditions.setValue(next, { emitEvent: false });
    this.form.controls.conditions.markAsDirty();
  }

  /** Quita ambas variantes de la línea de operador de `conditions` (al salir de ALQUILER). */
  private clearRentalOperatorConditions(): void {
    if (this.quotationModalReadonly()) return;
    const current = (this.form.controls.conditions.value ?? '').toString();
    const lines = current.split(/\r?\n/);
    const filtered = lines.filter(
      (l) =>
        l.trim() !== QuotationsPageComponent.RENTAL_OPERATOR_WITH_LINE &&
        l.trim() !== QuotationsPageComponent.RENTAL_OPERATOR_WITHOUT_LINE,
    );
    if (filtered.length === lines.length) return;
    const next = filtered.join('\n').replace(/\s+$/, '');
    this.form.controls.conditions.setValue(next, { emitEvent: false });
    this.form.controls.conditions.markAsDirty();
  }

  /**
   * Convierte importes de línea al cambiar la moneda de la cotización.
   * Debe ejecutarse **antes** de `syncExchangeRateValidators` para conservar el TC al pasar PEN→USD.
   * @returns false si se revirtió la moneda (error); true si el cambio es coherente.
   */
  private onFormMoneyChanged(
    prev: 'PEN' | 'USD',
    next: 'PEN' | 'USD',
    rateSnapshot: number | null | undefined,
  ): boolean {
    if (!this.modalOpen() || this.quotationModalReadonly()) return true;
    if (prev === next) return true;

    if (next === 'PEN' && this.linePricesCurrency === 'USD') {
      const r = Number(rateSnapshot);
      if (Number.isFinite(r) && r > 0) {
        this.multiplyAllLinePricesByRate(r);
        this.linePricesCurrency = 'PEN';
      }
      return true;
    }

    if (next === 'USD' && this.linePricesCurrency === 'PEN') {
      const r = this.resolveRateForPenToUsd(rateSnapshot);
      if (r == null) {
        this.errorMessage.set(
          'Indique el tipo de cambio (o ábrala desde una cotización en soles con TC guardado) para convertir los precios a dólares.',
        );
        this.form.patchValue({ money: 'PEN' }, { emitEvent: false });
        return false;
      }
      this.divideAllLinePricesByRate(r);
      this.linePricesCurrency = 'USD';
      return true;
    }

    return true;
  }

  /** Usuario seleccionó PEN antes de escribir el TC: al completar el tipo de cambio se aplican los soles. */
  private tryApplyUsdToPenWhenRateFilled(): void {
    if (!this.modalOpen() || this.quotationModalReadonly()) return;
    if (this.form.controls.money.value !== 'PEN') return;
    if (this.linePricesCurrency !== 'USD') return;
    const r = Number(this.form.controls.exchangeRate.value);
    if (!Number.isFinite(r) || r <= 0) return;
    this.multiplyAllLinePricesByRate(r);
    this.linePricesCurrency = 'PEN';
  }

  private resolveRateForPenToUsd(rateSnapshot: number | null | undefined): number | null {
    const n = Number(rateSnapshot);
    if (Number.isFinite(n) && n > 0) return n;
    const qid = this.editingQuotationId();
    if (qid == null) return null;
    const row = this.quotations().find((x) => x.id === qid);
    return row ? this.exchangeRateFromRow(row) : null;
  }

  private multiplyAllLinePricesByRate(rate: number): void {
    const mapPrice = (p: number) => this.round2(Number(p) * rate);
    const qid = this.editingQuotationId();
    if (qid == null) {
      this.draftLines.update((lines) =>
        lines.map((l) => ({ ...l, product_price: mapPrice(l.product_price) })),
      );
      if (this.lineForm.enabled) {
        const cur = this.lineForm.controls.product_price.value;
        this.lineForm.patchValue({ product_price: mapPrice(cur) }, { emitEvent: false });
      }
      return;
    }
    const lines = this.linesForQuotationId(qid);
    if (!lines.length) {
      if (this.lineForm.enabled) {
        const cur = this.lineForm.controls.product_price.value;
        this.lineForm.patchValue({ product_price: mapPrice(cur) }, { emitEvent: false });
      }
      return;
    }
    this.savingLine.set(true);
    this.errorMessage.set(null);
    const reqs = lines.map((l) =>
      this.qpApi.update(l.id, {
        product_price: mapPrice(Number(l.product_price)).toFixed(2),
      } as Partial<QuotationProductRow>),
    );
    forkJoin(reqs).subscribe({
      next: () => {
        this.savingLine.set(false);
        if (this.lineForm.enabled) {
          const cur = this.lineForm.controls.product_price.value;
          this.lineForm.patchValue({ product_price: mapPrice(cur) }, { emitEvent: false });
        }
        this.syncQuotationFinalPriceAfterLinesChange(qid);
      },
      error: (err) => {
        this.savingLine.set(false);
        this.errorMessage.set(this.fmt(err));
      },
    });
  }

  private divideAllLinePricesByRate(rate: number): void {
    const mapPrice = (p: number) => this.round2(Number(p) / rate);
    const qid = this.editingQuotationId();
    if (qid == null) {
      this.draftLines.update((lines) =>
        lines.map((l) => ({ ...l, product_price: mapPrice(l.product_price) })),
      );
      if (this.lineForm.enabled) {
        const cur = this.lineForm.controls.product_price.value;
        this.lineForm.patchValue({ product_price: mapPrice(cur) }, { emitEvent: false });
      }
      return;
    }
    const lines = this.linesForQuotationId(qid);
    if (!lines.length) {
      if (this.lineForm.enabled) {
        const cur = this.lineForm.controls.product_price.value;
        this.lineForm.patchValue({ product_price: mapPrice(cur) }, { emitEvent: false });
      }
      return;
    }
    this.savingLine.set(true);
    this.errorMessage.set(null);
    const reqs = lines.map((l) =>
      this.qpApi.update(l.id, {
        product_price: mapPrice(Number(l.product_price)).toFixed(2),
      } as Partial<QuotationProductRow>),
    );
    forkJoin(reqs).subscribe({
      next: () => {
        this.savingLine.set(false);
        if (this.lineForm.enabled) {
          const cur = this.lineForm.controls.product_price.value;
          this.lineForm.patchValue({ product_price: mapPrice(cur) }, { emitEvent: false });
        }
        this.syncQuotationFinalPriceAfterLinesChange(qid);
      },
      error: (err) => {
        this.savingLine.set(false);
        this.errorMessage.set(this.fmt(err));
      },
    });
  }

  isPenCurrency(): boolean {
    return this.form.controls.money.value === 'PEN';
  }

  linesForQuotationId(quotationId: number): QuotationProductRow[] {
    return this.qpItems()
      .filter((x) => x.quotation === quotationId)
      .sort((a, b) => a.id - b.id);
  }

  /** Subtotal de líneas para una cotización (precio × cantidad). */
  subtotalForQuotationId(quotationId: number): number {
    return this.linesForQuotationId(quotationId).reduce(
      (sum, l) => sum + l.cant * Number(l.product_price),
      0,
    );
  }

  /** Total neto: subtotal − descuento (no negativo). En el listado usa el total guardado. */
  netForQuotation(row: QuotationRow): number {
    if (!this.quotationLinesReady.has(row.id)) {
      const stored = Number(row.final_price);
      if (Number.isFinite(stored)) return Math.max(0, stored);
    }
    const sub = this.subtotalForQuotationId(row.id);
    const disc = Number(row.discount);
    return Math.max(0, sub - (Number.isFinite(disc) ? disc : 0));
  }

  /** Vista previa en el modal: borrador (cotización nueva) o líneas guardadas. */
  previewSubtotal(): number {
    const id = this.editingQuotationId();
    if (id == null) {
      return this.draftLines().reduce((s, l) => s + l.cant * l.product_price, 0);
    }
    return this.subtotalForQuotationId(id);
  }

  /** % actual del control (acotado 0–100). */
  private clampedDiscountPercent(): number {
    const p = Number(this.form.controls.discountPercent.value ?? 0);
    return Math.min(100, Math.max(0, Number.isFinite(p) ? p : 0));
  }

  /** Importe de descuento según subtotal y %. */
  previewDiscountAmount(): number {
    return this.previewSubtotal() * (this.clampedDiscountPercent() / 100);
  }

  previewFinal(): number {
    return Math.max(0, this.previewSubtotal() - this.previewDiscountAmount());
  }

  /** Convierte importe guardado en API + subtotal → % para el formulario. */
  private discountPercentFromStoredAmount(subtotal: number, discountAmount: number): number {
    if (subtotal <= 0) return 0;
    const pct = (Number(discountAmount) / subtotal) * 100;
    return Math.round(pct * 10000) / 10000;
  }

  private exchangeRateFromRow(row: QuotationRow): number | null {
    const r = row.exchange_rate;
    if (r == null || r === '') return null;
    const n = Number(r);
    return Number.isFinite(n) ? n : null;
  }

  /** Listado / PDF: tipo de cambio solo aplica en soles; si es nulo se muestra em dash. */
  formatExchangeRateDisplay(row: QuotationRow): string {
    if (row.money !== 'PEN') return '—';
    const n = this.exchangeRateFromRow(row);
    if (n == null) return '—';
    return n.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
  }

  /** Resumen del modal: TC del formulario o de la fila cargada. */
  previewExchangeRateLabel(): string {
    if (!this.isPenCurrency()) return '';
    const v = this.form.controls.exchangeRate.value;
    const n = v != null ? Number(v) : NaN;
    if (Number.isFinite(n)) {
      return n.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
    }
    const id = this.editingQuotationId();
    if (id != null) {
      const row = this.quotations().find((x) => x.id === id);
      if (row) return this.formatExchangeRateDisplay(row);
    }
    return '—';
  }

  setPageSize(size: number): void {
    this.pageSize.set(size);
    this.pageIndex.set(0);
  }

  prevPage(): void {
    this.pageIndex.update((i) => Math.max(0, i - 1));
  }

  nextPage(): void {
    const last = Math.max(0, this.totalPages() - 1);
    this.pageIndex.update((i) => Math.min(last, i + 1));
  }

  private clampQuotationPageIndex(): void {
    const tp = this.totalPages();
    if (tp === 0) {
      this.pageIndex.set(0);
      return;
    }
    if (this.pageIndex() >= tp) {
      this.pageIndex.set(tp - 1);
    }
  }

  canEditQuotation(q: QuotationRow): boolean {
    if (this.auth.isAdmin()) return true;
    const me = this.myUserId();
    return me != null && q.user === me;
  }

  /** Modal abierto: nueva cotización (sí) o edición con permiso. */
  canEditLinesInModal(): boolean {
    if (this.quotationModalReadonly()) return false;
    const id = this.editingQuotationId();
    if (id == null) return true;
    const row = this.quotations().find((x) => x.id === id);
    return row != null && this.canEditQuotation(row) && row.status !== 'APROBADA';
  }

  /** Aprobar solo por el apartado: el select de guardado no pasa la cotización a APROBADA. */
  formStatusOptions(): { value: QuotationStatus; label: string }[] {
    if (this.form.controls.status.value === 'APROBADA' || this.editingQuotationIsApproved()) {
      return [{ value: 'APROBADA', label: 'Aprobada' }];
    }
    return [
      { value: 'PENDIENTE', label: 'Pendiente' },
      { value: 'RECHAZADA', label: 'Rechazada' },
    ];
  }

  editingQuotationIsApproved(): boolean {
    const id = this.editingQuotationId();
    if (id == null) return false;
    return this.quotations().find((row) => row.id === id)?.status === 'APROBADA';
  }

  editingInternalOrderId(): number | null {
    const id = this.editingQuotationId();
    if (id == null) return null;
    const row = this.quotations().find((item) => item.id === id);
    return row ? this.internalOrderId(row) : null;
  }

  canApproveQuotation(row: QuotationRow): boolean {
    return this.canEditQuotation(row) && row.status !== 'APROBADA';
  }

  internalOrderId(row: QuotationRow): number | null {
    if (row.status !== 'APROBADA') return null;
    if (row.logistics_order_id != null && row.logistics_order_id > 0) return row.logistics_order_id;
    return this.logisticsOrderByQuotation()[row.id] ?? null;
  }

  approvalQuotation(): QuotationRow | null {
    const id = this.approvalQuotationId();
    if (id == null) return null;
    return this.quotations().find((row) => row.id === id) ?? null;
  }

  openApproval(row: QuotationRow): void {
    if (!this.canApproveQuotation(row)) return;
    this.approvalQuotationId.set(row.id);
    this.approvalChoices.set([]);
    this.approvalContext.set(null);
    this.approvalError.set(null);
    this.approvalResult.set(null);
    this.approvalLoading.set(true);
    this.approvalOpen.set(true);
    this.saleApproval.loadChoices(row.id, null).subscribe({
      next: (context) => {
        this.approvalContext.set(context);
        this.approvalChoices.set(context.choices);
        this.approvalLoading.set(false);
      },
      error: (err) => {
        this.approvalLoading.set(false);
        this.approvalError.set(this.fmt(err));
      },
    });
  }

  closeApproval(): void {
    if (this.approvalBusy()) return;
    this.approvalOpen.set(false);
  }

  approvalBlocked(): boolean {
    return approvalChoicesError(this.approvalChoices()) != null;
  }

  onApprovalChoices(choices: ApprovalChoice[]): void {
    this.approvalChoices.set(choices);
  }

  stockSummary(lines: { sku: string; qty: number }[]): string {
    return lines.map((row) => `${row.sku} x ${row.qty}`).join(', ');
  }

  approvalMoney(): QuotationMoney {
    return this.approvalContext()?.quotation.money ?? this.approvalQuotation()?.money ?? 'USD';
  }

  confirmApproval(): void {
    const id = this.approvalQuotationId();
    const context = this.approvalContext();
    const choices = this.approvalChoices();
    if (id == null || context == null || this.approvalBusy() || this.approvalLoading()) return;
    const blocked = approvalChoicesError(choices);
    if (blocked) {
      this.approvalError.set(blocked);
      return;
    }
    const proformaId = context.proforma?.id;
    if (proformaId == null) {
      this.approvalError.set(
        'Esta cotización no está ligada a una solicitud. El pedido se aprueba desde la solicitud de proforma.',
      );
      return;
    }
    this.approvalBusy.set(true);
    this.approvalError.set(null);
    const reference =
      context.proforma?.correlativo?.trim() ||
      context.quotation.correlativo?.trim() ||
      `Cotización #${id}`;
    this.proformaRequestsApi
      .patch(proformaId, { status: 'APROBADA', sold_items: soldItemsPayload(choices) })
      .pipe(
        switchMap((updated) =>
          this.saleApproval
            .finishApprovedSale({
              quotationId: id,
              logisticsOrderId: updated.logistics_order_id,
              choices,
              paymentMethods: context.quotation.payment_methods,
              money: context.quotation.money,
              reference,
            })
            .pipe(
              catchError((err) =>
                of({
                  logisticsOrderId: updated.logistics_order_id ?? null,
                  drafts: [],
                  stockLines: [],
                  warnings: [
                    `La venta quedó aprobada, pero no se pudieron armar los borradores. ${this.fmt(err)}`,
                  ],
                } satisfies SaleApprovalResult),
              ),
            ),
        ),
      )
      .subscribe({
        next: (result) => this.finishApproval(id, result),
        error: (err) => {
          this.approvalBusy.set(false);
          this.approvalError.set(this.fmt(err));
        },
      });
  }

  private finishApproval(quotationId: number, result: SaleApprovalResult): void {
    this.approvalBusy.set(false);
    this.approvalResult.set(result);
    const orderId = result.logisticsOrderId;
    if (orderId != null && orderId > 0) {
      this.logisticsOrderByQuotation.update((current) => ({ ...current, [quotationId]: orderId }));
    }
    this.reload();
  }

  private refreshLogisticsOrderIndex(): void {
    this.logisticsOrdersApi.list().subscribe({
      next: (orders) => this.logisticsOrderByQuotation.set(logisticsOrderIdByQuotation(orders)),
      error: () => undefined,
    });
  }

  reload(): void {
    const firstLoad = this.quotations().length === 0;
    if (firstLoad) this.loading.set(true);
    this.errorMessage.set(null);
    this.quotationsApi.list().subscribe({
      next: (q) => {
        const rows = Array.isArray(q) ? q : [];
        this.quotations.set([...rows].sort((a, b) => b.id - a.id));
        this.clampQuotationPageIndex();
        this.mergeUserDetailsFromQuotations(rows);
        this.hydrateSalesUsersFromQuotations(rows);
        this.loading.set(false);
        this.tryConsumeRouterQueryParams();
        this.loadQuotationCatalogs();
        if (firstLoad) this.refreshLogisticsOrderIndex();
      },
      error: (err) => {
        this.loading.set(false);
        this.errorMessage.set(this.fmt(err));
      },
    });
  }

  /** Formas de pago y clientes no bloquean la tabla. */
  private loadQuotationCatalogs(): void {
    if (!this.paymentMethods().length) {
      this.payApi.list().subscribe({
        next: (pm) => {
          this.paymentMethods.set(pm);
          if (pm.length && this.form.controls.payment_methods.value === 0) {
            this.form.patchValue({ payment_methods: pm[0].id });
          }
        },
        error: () => undefined,
      });
    }
    if (this.clients().length || this.clientsLoading()) return;
    this.clientsLoading.set(true);
    this.clientsApi.list().subscribe({
      next: (cl) => {
        this.clients.set(cl);
        this.clientsLoading.set(false);
        if (cl.length && this.form.controls.client.value === 0) {
          this.form.patchValue({ client: cl[0].id });
        }
      },
      error: () => this.clientsLoading.set(false),
    });
  }

  private rememberQuotationLines(quotationId: number, lines: QuotationProductRow[]): void {
    this.qpItems.update((prev) => [...prev.filter((line) => line.quotation !== quotationId), ...lines]);
    this.quotationLinesReady.add(quotationId);
  }

  private ensureQuotationLines(quotationId: number, done?: () => void): void {
    if (quotationId <= 0) {
      done?.();
      return;
    }
    if (this.quotationLinesReady.has(quotationId)) {
      done?.();
      return;
    }
    this.qpApi.listByQuotation(quotationId).subscribe({
      next: (lines) => {
        this.rememberQuotationLines(quotationId, lines);
        done?.();
      },
      error: (err) => {
        this.errorMessage.set(this.fmt(err));
        done?.();
      },
    });
  }

  private ensureQuotationLinesAsync(quotationId: number): Promise<void> {
    return new Promise((resolve) => this.ensureQuotationLines(quotationId, () => resolve()));
  }

  /**
   * Lee query params (`cotizacion`, `proformaRequest` + `client`) tras cargar datos.
   * Limpia la URL para no re-disparar al hacer reload.
   */
  private tryConsumeRouterQueryParams(): void {
    const qpm = this.route.snapshot.queryParamMap;
    const cotRaw = qpm.get('cotizacion');
    if (cotRaw) {
      const qid = Number(cotRaw);
      if (Number.isFinite(qid) && qid > 0) {
        void this.router.navigate([], {
          relativeTo: this.route,
          queryParams: { cotizacion: null },
          queryParamsHandling: 'merge',
          replaceUrl: true,
        });
        this.openQuotationFromDeepLink(qid);
        return;
      }
    }

    const prRaw = qpm.get('proformaRequest');
    const cliRaw = qpm.get('client');
    if (prRaw != null && cliRaw != null) {
      const pid = Number(prRaw);
      const cid = Number(cliRaw);
      if (Number.isFinite(pid) && Number.isFinite(cid) && pid > 0 && cid > 0) {
        const asgRaw = qpm.get('assignedUser');
        const aid = asgRaw != null ? Number(asgRaw) : NaN;
        const assignedUserId = Number.isFinite(aid) && aid > 0 ? aid : null;
        const pendingProducts = this.parseProductQtyList(qpm.get('products'));
        void this.router.navigate([], {
          relativeTo: this.route,
          queryParams: {
            proformaRequest: null,
            client: null,
            assignedUser: null,
            products: null,
          },
          queryParamsHandling: 'merge',
          replaceUrl: true,
        });
        this.pendingProformaRequestId.set(pid);
        queueMicrotask(() => this.openNewQuotationFromProforma(cid, assignedUserId, pendingProducts));
      }
    }
  }

  /** Abre cotización por id (desde solicitud de proforma u otra entrada profunda). */
  private openQuotationFromDeepLink(quotationId: number): void {
    const existing = this.quotations().find((x) => x.id === quotationId);
    const open = (row: QuotationRow): void => {
      if (this.canEditQuotation(row)) this.openEditQuotation(row);
      else this.openViewQuotation(row);
    };
    if (existing) {
      open(existing);
      return;
    }
    this.quotationsApi.retrieve(quotationId).subscribe({
      next: (row) => {
        this.quotations.update((qs) => {
          if (qs.some((x) => x.id === row.id)) return qs;
          return [...qs, row].sort((a, b) => b.id - a.id);
        });
        this.mergeUserDetailsFromQuotations([row]);
        open(row);
      },
      error: (err) => this.errorMessage.set(this.fmt(err)),
    });
  }

  /**
   * Nueva cotización pre-rellenada desde `/ventas/cotizaciones?proformaRequest=&client=` (y opcional `assignedUser`).
   */
  private parseProductQtyList(raw: string | null): { id: number; qty: number; inStock: boolean }[] {
    if (!raw?.trim()) return [];
    const out: { id: number; qty: number; inStock: boolean }[] = [];
    for (const part of raw.split(',')) {
      const [idRaw, qtyRaw, stockRaw] = part.split(':');
      const id = Number(idRaw);
      const qty = qtyRaw != null && qtyRaw !== '' ? Number(qtyRaw) : 1;
      if (!Number.isInteger(id) || id <= 0) continue;
      out.push({
        id,
        qty: Number.isFinite(qty) && qty > 0 ? qty : 1,
        inStock: stockRaw === 'S',
      });
    }
    return out;
  }

  private addDraftLineFromProduct(p: Product, cant = 1, inStock = false): void {
    const unit = this.unitPriceForCurrentMoney(this.productBaseUnitPriceUsdForQuotationType(p));
    const tempId = crypto.randomUUID();
    this.draftLines.update((lines) => {
      if (lines.some((line) => line.product === p.id)) return lines;
      return [
        ...lines,
        {
          tempId,
          product: p.id,
          cant,
          product_price: unit,
          line_sku: p.sku,
          line_description: p.description,
          line_datasheet: p.datasheet ?? '',
          delivery_time: inStock ? '0' : '',
          line_warranty: this.productWarrantyFromCatalog(p),
        },
      ];
    });
    if (!inStock) this.applySystemDeliveryToDraft(tempId, p.id);
  }

  /** Plazo del producto–proveedor, sin pisar un valor que el usuario ya escribió. */
  private applySystemDeliveryToDraft(tempId: string, productId: number): void {
    this.productSuppliersApi.leadTimeLabel(productId).subscribe((delivery) => {
      if (!delivery) return;
      this.draftLines.update((lines) =>
        lines.map((line) =>
          line.tempId === tempId && !line.delivery_time.trim() ? { ...line, delivery_time: delivery } : line,
        ),
      );
    });
  }

  private applySystemDeliveryToLineForm(productId: number): void {
    this.productSuppliersApi.leadTimeLabel(productId).subscribe((delivery) => {
      if (!delivery) return;
      if (this.lineForm.controls.product.value !== productId) return;
      if (this.lineForm.controls.delivery_time.value.trim()) return;
      this.lineForm.patchValue({ delivery_time: delivery }, { emitEvent: false });
    });
  }

  private preloadDraftProducts(products: { id: number; qty: number; inStock: boolean }[]): void {
    if (!products.length) return;
    const apply = (): void => {
      for (const item of products) {
        const found = this.productsCatalog().find((p) => p.id === item.id);
        if (found) {
          this.addDraftLineFromProduct(found, item.qty, item.inStock);
          continue;
        }
        this.productService.get(item.id).subscribe({
          next: (p) => {
            this.productsCatalog.update((rows) => (rows.some((row) => row.id === p.id) ? rows : [...rows, p]));
            this.addDraftLineFromProduct(p, item.qty, item.inStock);
          },
          error: () => undefined,
        });
      }
    };
    this.ensureProductsCatalog(apply, apply);
  }

  openNewQuotationFromProforma(
    clientId: number,
    assignedUserId: number | null,
    products: { id: number; qty: number; inStock?: boolean }[] = [],
  ): void {
    this.editingQuotationId.set(null);
    this.quotationModalReadonly.set(false);
    this.draftLines.set([]);
    this.resetLineEditor();
    const pm = this.paymentMethods()[0]?.id ?? 0;
    this.clientSearchQuery.set(this.clientName(clientId));
    const sellerId = this.myUserId();
    const adminPicksSeller =
      this.auth.isAdmin() && assignedUserId != null && assignedUserId > 0 ? assignedUserId : null;
    this.form.reset(
      {
        id: null,
        quotation_type: 'VENTA',
        money: 'USD',
        exchangeRate: null,
        rental_unit: null,
        rental_quantity: null,
        status: 'PENDIENTE',
        client: clientId,
        user: this.auth.isAdmin() ? adminPicksSeller : (sellerId ?? null),
        client_contact: null,
        discountPercent: 0,
        delivery_time: '',
        conditions: DEFAULT_QUOTATION_CONDITIONS,
        payment_methods: pm,
        works: '',
        see_sku: false,
      },
      { emitEvent: false },
    );
    this.prevMoneyForLines = 'USD';
    this.linePricesCurrency = 'USD';
    this.syncExchangeRateValidators('USD');
    this.syncRentalValidators('VENTA');
    this.syncDeliveryValidators('VENTA');
    this.modalOpen.set(true);
    this.clientPickerOpen.set(false);
    this.sellerPickerOpen.set(false);
    this.sellerSearchQuery.set('');
    this.applyQuotationModalReadonlyToForm();
    if (clientId > 0) {
      if (this.auth.isAdmin()) {
        this.sellerContactsLoading.set(true);
        this.ensureSalesUsersLoaded(() => {
          this.refreshSellerEligibility(this.form.controls.client.value);
        });
      } else {
        this.refreshSellerEligibility(clientId);
      }
    }
    this.preloadDraftProducts(products.map((item) => ({ ...item, inStock: !!item.inStock })));
  }

  /** Incorpora `user_detail` del API al catálogo para pickers y etiquetas sin GET extra. */
  private mergeUserDetailsFromQuotations(rows: QuotationRow[]): void {
    const additions: AdminUser[] = [];
    const have = new Set(this.salesUsersCatalog().map((u) => u.id));
    for (const row of rows) {
      const d = row.user_detail;
      if (!d || have.has(d.id)) continue;
      additions.push({
        id: d.id,
        username: d.username ?? '',
        email: d.email?.trim() ?? '',
        first_name: d.first_name ?? '',
        last_name: d.last_name ?? '',
        cellphone: d.cellphone?.trim(),
        is_active: true,
        is_superuser: false,
        profile: null,
      });
      have.add(d.id);
    }
    if (additions.length > 0) this.mergeSalesUsersIntoCatalog(additions);
  }

  /**
   * Completa `salesUsersCatalog` con GET por id para asesores que aparecen en cotizaciones
   * pero no vinieron en el listado global (p. ej. permisos distintos o lista incompleta).
   */
  private hydrateSalesUsersFromQuotations(rows: QuotationRow[]): void {
    const ids = [...new Set(rows.map((r) => r.user))].filter((id) => id > 0);
    const have = new Set(this.salesUsersCatalog().map((u) => u.id));
    const missing = ids.filter((id) => !have.has(id));
    if (missing.length === 0) return;
    forkJoin(
      missing.map((id) =>
        this.adminUsersApi.retrieve(id).pipe(catchError(() => of<AdminUser | null>(null))),
      ),
    ).subscribe((results) => {
      const additions = results.filter((u): u is AdminUser => u != null);
      if (additions.length === 0) return;
      this.mergeSalesUsersIntoCatalog(additions);
    });
  }

  /** Catálogo de usuarios para el selector de vendedor (solo admin en modal). */
  ensureSalesUsersLoaded(cb?: () => void): void {
    if (this.salesUsersCatalog().length > 0) {
      cb?.();
      return;
    }
    if (this.salesUsersLoading()) return;
    this.salesUsersLoading.set(true);
    this.adminUsersApi.list().subscribe({
      next: (users) => {
        this.mergeSalesUsersIntoCatalog(users);
        this.salesUsersLoading.set(false);
        cb?.();
      },
      error: (err) => {
        this.salesUsersLoading.set(false);
        this.errorMessage.set(this.fmt(err));
      },
    });
  }

  /**
   * Carga contactos del cliente (selector «Atención» + filtro de vendedores para admin).
   */
  refreshSellerEligibility(clientId: number, done?: () => void): void {
    if (clientId <= 0) {
      this.quotationClientContacts.set([]);
      this.sellerHasContacts.set(false);
      this.sellerEligibleIdsFromContacts.set(new Set());
      this.sellerContactsLoading.set(false);
      if (this.auth.isAdmin()) this.syncSellerFormToAllowedList();
      done?.();
      return;
    }
    this.sellerContactsLoading.set(true);
    this.clientContactsApi.listForClient(clientId).subscribe({
      next: (contacts) => {
        this.quotationClientContacts.set(contacts);
        const ids = new Set<number>();
        for (const c of contacts) {
          const uid = c.user ?? c.owner;
          if (uid != null && uid > 0) ids.add(uid);
        }
        this.sellerHasContacts.set(contacts.length > 0);
        this.sellerEligibleIdsFromContacts.set(ids);
        this.sellerContactsLoading.set(false);
        if (this.auth.isAdmin()) this.syncSellerFormToAllowedList();
        /** Un solo contacto visible → preseleccionar si aún no hay FK. En Ventas, solo los suyos. */
        const visible = this.restrictContactsToCurrentAdvisor(contacts);
        if (
          this.modalOpen() &&
          !this.quotationModalReadonly() &&
          visible.length === 1 &&
          this.form.controls.client_contact.value == null
        ) {
          this.form.patchValue({ client_contact: visible[0].id }, { emitEvent: false });
        }
        done?.();
      },
      error: () => {
        this.quotationClientContacts.set([]);
        this.sellerContactsLoading.set(false);
        this.sellerHasContacts.set(false);
        this.sellerEligibleIdsFromContacts.set(new Set());
        done?.();
      },
    });
  }

  sellerDisplay(u: AdminUser): string {
    const full = `${u.first_name} ${u.last_name}`.trim();
    return full || u.username || `Usuario #${u.id}`;
  }

  sellerLabelById(id: number): string {
    const u = this.salesUsersCatalog().find((x) => x.id === id);
    return u ? this.sellerDisplay(u) : `Usuario #${id}`;
  }

  /** Nombre para mostrar del contacto de atención (listado, PDF, búsqueda). */
  quotationClientContactDisplayName(row: QuotationRow): string {
    const d = row.client_contact_detail;
    if (d) {
      const n = d.nombre?.trim();
      if (n) return n;
      const full = `${d.contact_first_name ?? ''} ${d.contact_last_name ?? ''}`.trim();
      if (full) return full;
    }
    const cid = row.client_contact;
    if (cid != null && cid > 0) {
      const c = this.quotationClientContacts().find((x) => x.id === cid);
      if (c) return this.contactOptionLabel(c);
    }
    return '—';
  }

  contactOptionLabel(c: ClientContactRow): string {
    const full = `${c.contact_first_name ?? ''} ${c.contact_last_name ?? ''}`.trim();
    return full || `Contacto #${c.id}`;
  }

  /** Rol Ventas: en la cotización solo ve los contactos que tiene asignados. */
  isSalesAdvisor(): boolean {
    return this.auth.me()?.profile?.role === 'VENTAS';
  }

  /**
   * Opciones del selector «Contacto (atención)».
   * Ventas: contactos cuyo vendedor es el usuario actual.
   * Demás roles: todos los contactos del cliente.
   * Si la cotización ya tiene un contacto fuera de esa lista, se mantiene para no perderlo al guardar.
   */
  contactsForQuotationPicker(): ClientContactRow[] {
    const all = this.quotationClientContacts();
    const visible = this.restrictContactsToCurrentAdvisor(all);
    const selectedId = this.form.controls.client_contact.value;
    if (selectedId == null || selectedId <= 0 || visible.some((c) => c.id === selectedId)) {
      return visible;
    }
    const current = all.find((c) => c.id === selectedId);
    if (current) return [current, ...visible];
    const detail = this.editingQuotationRow()?.client_contact_detail;
    if (detail?.id === selectedId) {
      return [
        {
          id: detail.id,
          client: this.form.controls.client.value,
          contact_first_name: detail.contact_first_name ?? '',
          contact_last_name: detail.contact_last_name ?? '',
          email: detail.email,
          phone: detail.phone,
        },
        ...visible,
      ];
    }
    return visible;
  }

  /** En roles distintos de Ventas, el nombre incluye al asesor dueño del contacto. */
  contactPickerLabel(c: ClientContactRow): string {
    const name = this.contactOptionLabel(c);
    if (this.isSalesAdvisor()) return name;
    const advisor = this.contactAdvisorLabel(c);
    return advisor ? `${name} · ${advisor}` : name;
  }

  private restrictContactsToCurrentAdvisor(contacts: ClientContactRow[]): ClientContactRow[] {
    if (!this.isSalesAdvisor()) return contacts;
    const me = this.myUserId();
    if (me == null) return [];
    return contacts.filter((c) => this.contactAssignedToUser(c, me));
  }

  /** El contacto pertenece al asesor cuando `user` (o el encargado anidado) es ese usuario. */
  private contactAssignedToUser(c: ClientContactRow, userId: number): boolean {
    if (c.user != null && c.user > 0) return c.user === userId;
    if (c.owner_user?.id === userId) return true;
    if (c.encargado?.id === userId) return true;
    if (c.owner != null && c.owner > 0) return c.owner === userId;
    return false;
  }

  private contactAdvisorLabel(c: ClientContactRow): string {
    const fromEncargado = c.encargado?.nombre?.trim();
    if (fromEncargado) return fromEncargado;
    const owner = c.owner_user;
    if (!owner) return '';
    const full = `${owner.first_name ?? ''} ${owner.last_name ?? ''}`.trim();
    return full || owner.username || '';
  }

  /** Listado / PDF: prioriza `user_detail` del API, luego catálogo. */
  asesorDisplayFromRow(row: QuotationRow): string {
    const d = row.user_detail;
    if (d?.nombre?.trim()) return d.nombre.trim();
    if (d) {
      const full = `${(d.first_name ?? '').trim()} ${(d.last_name ?? '').trim()}`.trim();
      if (full) return full;
      if (d.username?.trim()) return d.username.trim();
    }
    return this.asesorNombreApellidosById(row.user);
  }

  /** Listado y filtros: nombre y apellidos del asesor (prioridad sobre usuario). */
  asesorNombreApellidosById(id: number): string {
    const u = this.salesUsersCatalog().find((x) => x.id === id);
    if (!u) return `Usuario #${id}`;
    const first = (u.first_name ?? '').trim();
    const last = (u.last_name ?? '').trim();
    const full = `${first} ${last}`.trim();
    if (full) return full;
    return u.username || `Usuario #${id}`;
  }

  /** Si el vendedor elegido no está permitido, se ajusta al primero de la lista o null. */
  private syncSellerFormToAllowedList(): void {
    if (!this.auth.isAdmin()) return;
    const allowed = this.eligibleSalesUsers();
    const cur = this.form.controls.user.value;
    const allowedIds = new Set(allowed.map((u) => u.id));
    if (allowed.length === 0) {
      if (cur != null) {
        this.form.patchValue({ user: null }, { emitEvent: false });
      }
      this.sellerSearchQuery.set('');
      return;
    }
    if (cur == null || !allowedIds.has(cur)) {
      this.form.patchValue({ user: allowed[0]?.id ?? null }, { emitEvent: false });
    }
    const uid = this.form.controls.user.value;
    this.sellerSearchQuery.set(uid != null && uid > 0 ? this.sellerLabelById(uid) : '');
  }

  onSellerSearchInput(ev: Event): void {
    const v = (ev.target as HTMLInputElement).value;
    this.sellerSearchQuery.set(v);
    this.sellerPickerOpen.set(true);
  }

  openSellerPicker(): void {
    if (!this.auth.isAdmin()) return;
    this.ensureSalesUsersLoaded(() => this.sellerPickerOpen.set(true));
  }

  closeSellerPickerSoon(): void {
    setTimeout(() => this.sellerPickerOpen.set(false), 180);
  }

  selectSeller(u: AdminUser): void {
    this.form.patchValue({ user: u.id }, { emitEvent: false });
    this.sellerSearchQuery.set(this.sellerDisplay(u));
    this.sellerPickerOpen.set(false);
  }

  /** `onUnavailable` se invoca si el catálogo no llega (error o carga ya en curso). */
  ensureProductsCatalog(cb?: () => void, onUnavailable?: () => void): void {
    if (this.productsCatalog().length > 0) {
      cb?.();
      return;
    }
    if (this.productsCatalogLoading()) {
      onUnavailable?.();
      return;
    }
    this.productsCatalogLoading.set(true);
    this.errorMessage.set(null);
    this.productService.list().subscribe({
      next: (rows) => {
        this.productsCatalog.set(rows);
        this.productsCatalogLoading.set(false);
        cb?.();
      },
      error: (err) => {
        this.productsCatalogLoading.set(false);
        this.errorMessage.set(this.fmt(err));
        onUnavailable?.();
      },
    });
  }

  /**
   * Nombre del cliente para mostrar en tabla / vista.
   *
   * `GET /clients/` está acotado al vendedor (solo "míos"), pero el listado de cotizaciones
   * puede incluir clientes ajenos. Por eso, si no está en el catálogo local, se cae a
   * `client_detail` que viaja anidado en la cotización (read-only desde el serializer).
   */
  clientName(id: number): string {
    const c = this.clients().find((x) => x.id === id);
    if (c) return c.name;
    const fromQuotation = this.quotations().find((q) => q.client === id && q.client_detail?.name);
    const detailName = fromQuotation?.client_detail?.name;
    return detailName ? detailName : `#${id}`;
  }

  /**
   * Etiqueta "Nombre · RUC" del cliente de una cotización para el input del modal.
   * Prefiere `client_detail` (viene anidado siempre), luego el catálogo local; si no hay nada
   * cae al formato `#id`.
   */
  clientDisplayForRow(row: QuotationRow): string {
    if (!row.client) return '';
    const detail = row.client_detail;
    if (detail?.name) {
      return detail.ruc ? `${detail.name} · ${detail.ruc}` : detail.name;
    }
    const local = this.clients().find((x) => x.id === row.client);
    if (local) return local.ruc ? `${local.name} · ${local.ruc}` : local.name;
    return `#${row.client}`;
  }

  /**
   * Cliente para el PDF: prefiere el catálogo local (cuando es propio, trae `address` y más),
   * y como respaldo arma un `ClientRow` mínimo a partir de `client_detail` (cotizaciones ajenas
   * donde `GET /clients/` no incluye al cliente porque está acotado al vendedor).
   */
  private clientForPdf(row: QuotationRow): ClientRow | undefined {
    const local = this.clients().find((c) => c.id === row.client);
    if (local) return local;
    const detail = row.client_detail;
    if (!detail) return undefined;
    return { id: detail.id, name: detail.name, ruc: detail.ruc ?? '' };
  }

  productOptionLabel(p: Product | null): string {
    if (!p) return '';
    return `${p.sku} — ${p.description}`;
  }

  productLineLabel(line: QuotationProductRow): string {
    if (line.line_sku) return line.line_sku;
    const p = this.productsCatalog().find((x) => x.id === line.product);
    return p ? p.sku : `#${line.product}`;
  }

  productLineDescription(line: QuotationProductRow): string {
    if (line.line_description) return line.line_description;
    const p = this.productsCatalog().find((x) => x.id === line.product);
    return p ? p.description : '—';
  }

  /**
   * Construye el prefijo de descripción que precede a cada línea cuando la cotización es de alquiler.
   * Singular/plural en días; "Alquiler mensual" para 1 mes, "Alquiler mensual (N meses)" para N>1.
   * Vacío si no es alquiler o si faltan datos válidos.
   */
  private buildRentalPrefix(
    qType: QuotationType | null | undefined,
    unit: RentalUnit | null | undefined,
    qty: number | null | undefined,
  ): string {
    if (qType !== 'ALQUILER' || !unit) return '';
    const n = Number(qty ?? 0);
    if (!Number.isFinite(n) || n < 1) return '';
    if (unit === 'DIAS') return `ALQUILER POR ${n} DÍA${n === 1 ? '' : 'S'}`;
    return n > 1 ? `Alquiler mensual (${n} meses)` : 'Alquiler mensual';
  }

  /** Prefijo a partir de la cotización guardada (PDF, vista en modo edición/lectura). */
  rentalPrefixForRow(row: QuotationRow): string {
    return this.buildRentalPrefix(row.quotation_type, row.rental_unit, row.rental_quantity);
  }

  /** Prefijo a partir del estado actual del formulario (modal en creación/edición). */
  rentalPrefixForForm(): string {
    const v = this.form.getRawValue();
    return this.buildRentalPrefix(v.quotation_type, v.rental_unit, v.rental_quantity);
  }

  /**
   * Descripción visible de una línea con prefijo de alquiler anteponiéndose.
   * Si se pasa `row`, lee los campos de alquiler de la cotización guardada; si no, del formulario.
   */
  displayLineDescription(line: QuotationProductRow, row?: QuotationRow | null): string {
    const base = this.productLineDescription(line);
    const prefix = row ? this.rentalPrefixForRow(row) : this.rentalPrefixForForm();
    return prefix ? `${prefix} - ${base}` : base;
  }

  /** Descripción visible de un draft (cotización aún no guardada): siempre usa el formulario. */
  displayDraftDescription(d: DraftQuotationLine): string {
    const base = this.draftLineDescription(d);
    const prefix = this.rentalPrefixForForm();
    return prefix ? `${prefix} - ${base}` : base;
  }

  /** Cotización en edición/lectura actual (o null si es creación nueva). */
  editingQuotationRow(): QuotationRow | null {
    const id = this.editingQuotationId();
    if (id == null) return null;
    return this.quotations().find((x) => x.id === id) ?? null;
  }

  onClientSearchInput(ev: Event): void {
    const v = (ev.target as HTMLInputElement).value;
    this.clientSearchQuery.set(v);
    this.clientPickerOpen.set(true);
  }

  onProductSearchInput(ev: Event): void {
    const v = (ev.target as HTMLInputElement).value;
    this.productSearchQuery.set(v);
    this.productPickerOpen.set(true);
  }

  selectClient(c: ClientRow): void {
    this.form.patchValue({ client: c.id, client_contact: null });
    this.clientSearchQuery.set(`${c.name}${c.ruc ? ` · ${c.ruc}` : ''}`);
    this.clientPickerOpen.set(false);
    if (this.modalOpen()) {
      if (this.auth.isAdmin()) {
        this.ensureSalesUsersLoaded(() => this.refreshSellerEligibility(c.id));
      } else {
        this.refreshSellerEligibility(c.id);
      }
    }
  }

  /** Rellena texto de línea desde el producto; si no se cambian, al guardar se envían vacíos (el API copia del catálogo). */
  patchLineFormFromProduct(p: Product): void {
    this.lineForm.enable({ emitEvent: false });
    const baseUsd = this.productBaseUnitPriceUsdForQuotationType(p);
    const unit = this.unitPriceForCurrentMoney(baseUsd);
    this.lineForm.patchValue(
      {
        id: null,
        product: p.id,
        cant: 1,
        product_price: unit,
        line_sku: p.sku,
        line_description: p.description,
        line_datasheet: p.datasheet ?? '',
        delivery_time: '',
        line_warranty: this.productWarrantyFromCatalog(p),
      },
      { emitEvent: false },
    );
    this.applySystemDeliveryToLineForm(p.id);
  }

  selectProduct(p: Product): void {
    const keepCant =
      this.lineEditorMode() === 'edit' ? this.lineForm.controls.cant.value : 1;
    this.patchLineFormFromProduct(p);
    if (this.lineEditorMode() === 'edit') {
      this.lineForm.patchValue({ cant: keepCant }, { emitEvent: false });
    }
    this.productSearchQuery.set(this.productOptionLabel(p));
    this.productPickerOpen.set(false);
  }

  /**
   * Campos de texto de línea para la API: si coinciden con el producto, cadena vacía (backend rellena desde catálogo).
   */
  private lineTextFieldsForApi(
    productId: number,
    line_sku: string,
    line_description: string,
    line_datasheet: string,
  ): { line_sku: string; line_description: string; line_datasheet: string } {
    const p = this.productsCatalog().find((x) => x.id === productId);
    if (!p) {
      return {
        line_sku: line_sku.trim(),
        line_description: line_description.trim(),
        line_datasheet: line_datasheet.trim(),
      };
    }
    const sku = line_sku.trim();
    const desc = line_description.trim();
    const ds = line_datasheet.trim();
    const skuMatch = sku === '' || sku === p.sku;
    const descMatch = desc === '' || desc === p.description;
    const dsMatch = ds === '' || ds === (p.datasheet ?? '');
    if (skuMatch && descMatch && dsMatch) {
      return { line_sku: '', line_description: '', line_datasheet: '' };
    }
    return { line_sku: sku, line_description: desc, line_datasheet: ds };
  }

  private lineFieldsForApi(
    productId: number,
    quotationType: QuotationType,
    line_sku: string,
    line_description: string,
    line_datasheet: string,
    delivery_time: string,
    line_warranty: string,
  ): Record<string, string> {
    const texts = this.lineTextFieldsForApi(productId, line_sku, line_description, line_datasheet);
    const result: Record<string, string> = { ...texts };
    const dt = delivery_time.trim();
    if (quotationType === 'VENTA' || quotationType === 'ALQUILER' || quotationType === 'SERVICIO') {
      result['delivery_time'] = dt;
    } else if (dt) {
      result['delivery_time'] = dt;
    }
    const warranty = line_warranty.trim();
    const p = this.productsCatalog().find((x) => x.id === productId);
    const catalogWarranty = this.productWarrantyFromCatalog(p);
    result['line_warranty'] = warranty === '' || warranty === catalogWarranty ? '' : warranty;
    return result;
  }

  displayLineDeliveryTime(line: QuotationProductRow): string {
    const t = line.delivery_time?.trim();
    return t || '—';
  }

  displayDraftDeliveryTime(d: DraftQuotationLine): string {
    const t = d.delivery_time.trim();
    return t || '—';
  }

  displayLineWarranty(line: QuotationProductRow): string {
    const t = line.line_warranty?.trim();
    if (t) return t;
    const p = this.productsCatalog().find((x) => x.id === line.product);
    return this.productWarrantyFromCatalog(p) || '—';
  }

  displayDraftWarranty(d: DraftQuotationLine): string {
    const t = d.line_warranty.trim();
    if (t) return t;
    const p = this.productsCatalog().find((x) => x.id === d.product);
    return this.productWarrantyFromCatalog(p) || '—';
  }

  private resetLineEditor(): void {
    this.lineEditorMode.set('idle');
    this.editingLineId.set(null);
    this.editingDraftTempId.set(null);
    this.productSearchQuery.set('');
    this.productPickerOpen.set(false);
    if (this.modalOpen()) {
      this.applyQuotationModalReadonlyToForm();
    } else {
      this.lineForm.disable({ emitEvent: false });
    }
  }

  /**
   * Solo lectura: desactiva el FormGroup (evita `[disabled]` en plantilla con formControlName).
   * Edición: reactiva la cabecera y desactiva el subgrupo de línea si no hay editor abierto.
   */
  private applyQuotationModalReadonlyToForm(): void {
    if (this.quotationModalReadonly()) {
      this.form.disable({ emitEvent: false });
      return;
    }
    this.form.enable({ emitEvent: false });
    if (this.editingQuotationIsApproved()) {
      this.form.controls.status.disable({ emitEvent: false });
    }
    if (this.lineEditorMode() === 'idle') {
      this.lineForm.disable({ emitEvent: false });
    } else {
      this.lineForm.enable({ emitEvent: false });
    }
  }

  openClientPicker(): void {
    this.clientPickerOpen.set(true);
  }

  openProductPicker(): void {
    this.ensureProductsCatalog(() => this.productPickerOpen.set(true));
  }

  /** Evita que el blur cierre el menú antes del click en una opción. */
  closeClientPickerSoon(): void {
    setTimeout(() => this.clientPickerOpen.set(false), 180);
  }

  closeProductPickerSoon(): void {
    setTimeout(() => this.productPickerOpen.set(false), 180);
  }

  openNewQuotation(): void {
    this.pendingProformaRequestId.set(null);
    this.editingQuotationId.set(null);
    this.quotationModalReadonly.set(false);
    this.draftLines.set([]);
    this.resetLineEditor();
    const cl = this.clients()[0]?.id ?? 0;
    const pm = this.paymentMethods()[0]?.id ?? 0;
    this.clientSearchQuery.set(cl ? this.clientName(cl) : '');
    const sellerId = this.myUserId();
    this.form.reset(
      {
        id: null,
        quotation_type: 'VENTA',
        money: 'USD',
        exchangeRate: null,
        rental_unit: null,
        rental_quantity: null,
        status: 'PENDIENTE',
        client: cl,
        /** Admin elige vendedor; ventas envía siempre su propio usuario al guardar. */
        user: this.auth.isAdmin() ? null : (sellerId ?? null),
        client_contact: null,
        discountPercent: 0,
        delivery_time: '',
        conditions: DEFAULT_QUOTATION_CONDITIONS,
        payment_methods: pm,
        works: '',
        see_sku: false,
      },
      { emitEvent: false },
    );
    this.prevMoneyForLines = 'USD';
    this.linePricesCurrency = 'USD';
    this.syncExchangeRateValidators('USD');
    this.syncRentalValidators('VENTA');
    this.syncDeliveryValidators('VENTA');
    this.modalOpen.set(true);
    this.clientPickerOpen.set(false);
    this.sellerPickerOpen.set(false);
    this.sellerSearchQuery.set('');
    this.applyQuotationModalReadonlyToForm();
    if (cl > 0) {
      if (this.auth.isAdmin()) {
        this.sellerContactsLoading.set(true);
        this.ensureSalesUsersLoaded(() => {
          this.refreshSellerEligibility(this.form.controls.client.value);
        });
      } else {
        this.refreshSellerEligibility(cl);
      }
    }
  }

  /** Abre el modal solo lectura (ver cabecera y líneas). */
  openViewQuotation(row: QuotationRow): void {
    this.quotationModalReadonly.set(true);
    this.editingQuotationId.set(row.id);
    this.draftLines.set([]);
    this.resetLineEditor();
    this.clientSearchQuery.set(this.clientDisplayForRow(row));
    this.patchQuotationForm(row);
    this.modalOpen.set(true);
    this.clientPickerOpen.set(false);
    this.sellerPickerOpen.set(false);
    if (this.auth.isAdmin()) {
      this.sellerContactsLoading.set(true);
      this.ensureSalesUsersLoaded(() => this.refreshSellerEligibility(row.client));
    } else {
      this.sellerSearchQuery.set('');
      this.refreshSellerEligibility(row.client);
    }
    this.applyQuotationModalReadonlyToForm();
    this.ensureQuotationLines(row.id, () => this.refreshOpenDiscount(row));
    this.ensureProductsCatalog();
  }

  openEditQuotation(row: QuotationRow): void {
    if (!this.canEditQuotation(row)) return;
    this.quotationModalReadonly.set(false);
    this.editingQuotationId.set(row.id);
    this.draftLines.set([]);
    this.resetLineEditor();
    this.clientSearchQuery.set(this.clientDisplayForRow(row));
    this.patchQuotationForm(row);
    this.modalOpen.set(true);
    this.clientPickerOpen.set(false);
    this.sellerPickerOpen.set(false);
    if (this.auth.isAdmin()) {
      this.sellerContactsLoading.set(true);
      this.ensureSalesUsersLoaded(() => {
        this.refreshSellerEligibility(row.client);
      });
    } else {
      this.sellerSearchQuery.set('');
      this.refreshSellerEligibility(row.client);
    }
    this.applyQuotationModalReadonlyToForm();
    this.ensureQuotationLines(row.id, () => {
      this.completeStoredQuotationFromSystem(row);
      this.refreshOpenDiscount(row);
    });
    this.ensureProductsCatalog();
  }

  /**
   * Una cotización ya guardada puede haber quedado sin precio o sin plazo.
   * Los completa con el precio del producto y el tiempo del proveedor, sin pisar lo escrito.
   */
  private completeStoredQuotationFromSystem(row: QuotationRow): void {
    if (!this.canEditQuotation(row)) return;
    const lines = this.linesForQuotationId(row.id).filter((line) => this.storedLineNeedsSystemData(line));
    if (!lines.length) return;
    forkJoin(lines.map((line) => this.systemPatchForStoredLine(line))).subscribe((patches) => {
      const updates = patches.filter(
        (item): item is { id: number; body: Partial<QuotationProductRow> } => item != null,
      );
      if (!updates.length) return;
      from(updates)
        .pipe(
          concatMap((item) => this.qpApi.update(item.id, item.body)),
          toArray(),
        )
        .subscribe({
          next: () => {
            this.quotationLinesReady.delete(row.id);
            this.ensureQuotationLines(row.id, () => {
              this.refreshOpenDiscount(row);
              this.syncQuotationFinalPriceAfterLinesChange(row.id, { touchCreationDate: false });
            });
          },
          error: () => undefined,
        });
    });
  }

  private storedLineNeedsSystemData(line: QuotationProductRow): boolean {
    return !(Number(line.product_price) > 0) || !(line.delivery_time ?? '').trim();
  }

  private systemPatchForStoredLine(
    line: QuotationProductRow,
  ): Observable<{ id: number; body: Partial<QuotationProductRow> } | null> {
    const priceMissing = !(Number(line.product_price) > 0);
    const deliveryMissing = !(line.delivery_time ?? '').trim();
    if (!priceMissing && !deliveryMissing) return of(null);
    return this.productService.get(line.product).pipe(
      catchError(() => of(null)),
      concatMap((product) => {
        const body: Partial<QuotationProductRow> = {};
        if (priceMissing && product) {
          const unit = this.unitPriceForCurrentMoney(this.productBaseUnitPriceUsdForQuotationType(product));
          if (unit > 0) body.product_price = unit.toFixed(2);
        }
        if (!deliveryMissing) return of(Object.keys(body).length ? { id: line.id, body } : null);
        return this.productSuppliersApi.leadTimeLabel(line.product).pipe(
          map((delivery) => {
            if (delivery) body.delivery_time = delivery;
            return Object.keys(body).length ? { id: line.id, body } : null;
          }),
        );
      }),
    );
  }

  private patchQuotationForm(row: QuotationRow): void {
    const sub = this.quotationLinesReady.has(row.id)
      ? this.subtotalForQuotationId(row.id)
      : this.storedSubtotal(row);
    this.form.patchValue(
      {
        id: row.id,
        quotation_type: row.quotation_type,
        money: row.money,
        exchangeRate: this.exchangeRateFromRow(row),
        rental_unit: row.rental_unit ?? null,
        rental_quantity: row.rental_quantity ?? null,
        status: row.status,
        client: row.client,
        client_contact: row.client_contact ?? null,
        user: row.user,
        discountPercent: this.discountPercentFromStoredAmount(sub, Number(row.discount)),
        delivery_time: String(row.delivery_time ?? '').trim(),
        conditions: row.conditions ?? '',
        payment_methods: row.payment_methods,
        works: row.works ?? '',
        see_sku: row.see_sku,
      },
      { emitEvent: false },
    );
    this.prevMoneyForLines = row.money;
    this.linePricesCurrency = row.money;
    this.syncExchangeRateValidators(row.money);
    this.syncRentalValidators(row.quotation_type);
    this.syncDeliveryValidators(row.quotation_type);
  }

  private refreshOpenDiscount(row: QuotationRow): void {
    if (this.editingQuotationId() !== row.id) return;
    const sub = this.subtotalForQuotationId(row.id);
    this.form.patchValue(
      { discountPercent: this.discountPercentFromStoredAmount(sub, Number(row.discount)) },
      { emitEvent: false },
    );
  }

  private storedSubtotal(row: QuotationRow): number {
    const net = Number(row.final_price);
    const disc = Number(row.discount);
    if (Number.isFinite(net) && Number.isFinite(disc)) return Math.max(0, net + disc);
    return 0;
  }

  closeQuotationModal(): void {
    this.modalOpen.set(false);
    this.errorMessage.set(null);
    this.sellerPickerOpen.set(false);
    this.draftLines.set([]);
    this.resetLineEditor();
    this.quotationModalReadonly.set(false);
  }

  saveQuotation(): void {
    if (this.lineEditorMode() !== 'idle') {
      this.errorMessage.set('Guarde o cancele la línea en edición antes de guardar la cotización.');
      return;
    }
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      return;
    }
    const v = this.form.getRawValue();
    const id = this.editingQuotationId();
    const prefixOk =
      this.auth.quotationPrefix() != null &&
      this.auth.quotationPrefix() !== '' &&
      this.auth.quotationPrefix() !== '—';
    if (id == null && !this.auth.isAdmin() && !prefixOk) {
      this.errorMessage.set(
        'Configure el prefijo de cotizaciones en su perfil antes de crear una cotización.',
      );
      return;
    }
    let quotationUserId: number;
    if (this.auth.isAdmin()) {
      if (v.user == null || v.user <= 0) {
        this.errorMessage.set('Seleccione el usuario vendedor de la cotización.');
        return;
      }
      quotationUserId = v.user;
    } else {
      const uid = this.myUserId();
      if (uid == null || uid <= 0) {
        this.errorMessage.set('No se pudo determinar su usuario. Cierre sesión y vuelva a entrar.');
        return;
      }
      quotationUserId = uid;
    }

    const headerDelivery = this.headerDeliveryTimeForSave(
      v.quotation_type,
      v.delivery_time,
      id == null ? this.draftLines() : this.linesForQuotationId(id),
    );
    if (!headerDelivery) {
      this.errorMessage.set('Añada al menos un producto con tiempo de entrega.');
      return;
    }

    this.saving.set(true);
    this.errorMessage.set(null);
    const sub = this.previewSubtotal();
    const discAmt = this.previewDiscountAmount();
    const finalNet = Math.max(0, sub - discAmt);
    let clientContactId = v.client_contact ?? null;
    const visibleContacts = this.restrictContactsToCurrentAdvisor(this.quotationClientContacts());
    if (clientContactId == null && v.client > 0 && visibleContacts.length === 1) {
      clientContactId = visibleContacts[0].id;
    }
    const body: Record<string, unknown> = {
      quotation_type: v.quotation_type,
      money: v.money,
      client: v.client,
      client_contact: clientContactId,
      user: quotationUserId,
      /** API histórico: importe descontado (compatible con `subtotal − discount`). */
      discount: discAmt.toFixed(2),
      final_price: finalNet.toFixed(2),
      delivery_time: headerDelivery,
      conditions: v.conditions,
      payment_methods: v.payment_methods,
      works: v.works,
      see_sku: v.see_sku,
    };
    const existing = id == null ? null : this.quotations().find((row) => row.id === id);
    if (existing?.status !== 'APROBADA') {
      body['status'] = v.status;
    }
    if (v.money === 'PEN') {
      body['exchange_rate'] = Number(v.exchangeRate).toFixed(4);
    } else {
      body['exchange_rate'] = null;
    }
    if (v.quotation_type === 'ALQUILER') {
      body['rental_unit'] = v.rental_unit;
      body['rental_quantity'] = v.rental_quantity;
    } else {
      body['rental_unit'] = null;
      body['rental_quantity'] = null;
    }
    if (id == null && v.id != null) {
      body['id'] = v.id;
    }

    if (id == null) {
      this.quotationsApi
        .create(body as Partial<QuotationRow>)
        .pipe(
          concatMap((qRow) => {
            const drafts = this.draftLines();
            if (!drafts.length) return of(qRow);
            return from(drafts).pipe(
              concatMap((d) => {
                const fields = this.lineFieldsForApi(
                  d.product,
                  qRow.quotation_type,
                  d.line_sku,
                  d.line_description,
                  d.line_datasheet,
                  d.delivery_time,
                  d.line_warranty,
                );
                return this.qpApi.create({
                  quotation: qRow.id,
                  product: d.product,
                  cant: d.cant,
                  product_price: Number(d.product_price).toFixed(2),
                  ...fields,
                } as Partial<QuotationProductRow>);
              }),
              toArray(),
              map(() => qRow),
            );
          }),
        )
        .subscribe({
          next: (qRow) => {
            const pending = this.pendingProformaRequestId();
            const finalizeCreate = (): void => {
              this.saving.set(false);
              this.modalOpen.set(false);
              this.draftLines.set([]);
              this.resetLineEditor();
              this.syncQuotationFinalPriceAfterLinesChange(qRow.id, { touchCreationDate: false });
            };
            if (pending == null) {
              finalizeCreate();
              return;
            }
            this.proformaRequestsApi.patch(pending, { quotation: qRow.id }).subscribe({
              next: () => {
                this.pendingProformaRequestId.set(null);
                finalizeCreate();
              },
              error: (err) => {
                this.saving.set(false);
                this.errorMessage.set(this.fmt(err));
              },
            });
          },
          error: (err) => {
            this.saving.set(false);
            this.errorMessage.set(this.fmt(err));
          },
        });
      return;
    }

    this.patchQuotationOnEdit(id, body as Partial<QuotationRow>).subscribe({
      next: () => {
        this.saving.set(false);
        this.modalOpen.set(false);
        this.reload();
      },
      error: (err) => {
        this.saving.set(false);
        this.errorMessage.set(this.fmt(err));
      },
    });
  }

  removeQuotation(row: QuotationRow): void {
    if (!this.canEditQuotation(row)) return;
    if (!window.confirm(`¿Eliminar la cotización ${row.correlativo}?`)) return;
    this.errorMessage.set(null);
    this.quotationsApi.delete(row.id).subscribe({
      next: () => {
        this.reload();
      },
      error: (err) => this.errorMessage.set(this.fmt(err)),
    });
  }

  beginAddLineInModal(): void {
    if (this.quotationModalReadonly()) return;
    const qid = this.editingQuotationId();
    if (qid != null) {
      const row = this.quotations().find((x) => x.id === qid);
      if (!row || !this.canEditQuotation(row) || row.status === 'APROBADA') return;
    }
    this.ensureProductsCatalog(() => {
      const first = this.productsCatalog()[0];
      if (!first) {
        this.errorMessage.set('No hay productos en catálogo.');
        return;
      }
      this.lineEditorMode.set('new');
      this.editingLineId.set(null);
      this.editingDraftTempId.set(null);
      this.patchLineFormFromProduct(first);
      this.productSearchQuery.set(this.productOptionLabel(first));
      this.productPickerOpen.set(false);
      this.applyQuotationModalReadonlyToForm();
    });
  }

  beginEditServerLineInModal(row: QuotationProductRow): void {
    if (this.quotationModalReadonly()) return;
    const q = this.quotations().find((x) => x.id === row.quotation);
    if (!q || !this.canEditQuotation(q) || q.status === 'APROBADA') return;
    this.ensureProductsCatalog(() => {
      this.lineEditorMode.set('edit');
      this.editingLineId.set(row.id);
      this.editingDraftTempId.set(null);
      const p = this.productsCatalog().find((x) => x.id === row.product);
      this.lineForm.patchValue(
        {
          id: row.id,
          product: row.product,
          cant: row.cant,
          product_price: Number(row.product_price),
          line_sku: row.line_sku ?? p?.sku ?? '',
          line_description: row.line_description ?? p?.description ?? '',
          line_datasheet: row.line_datasheet ?? p?.datasheet ?? '',
          delivery_time: row.delivery_time ?? '',
          line_warranty: row.line_warranty ?? this.productWarrantyFromCatalog(p),
        },
        { emitEvent: false },
      );
      this.productSearchQuery.set(p ? this.productOptionLabel(p) : `#${row.product}`);
      this.productPickerOpen.set(false);
      this.applyQuotationModalReadonlyToForm();
    });
  }

  beginEditDraftLineInModal(d: DraftQuotationLine): void {
    if (this.quotationModalReadonly()) return;
    this.ensureProductsCatalog(() => {
      const p = this.productsCatalog().find((x) => x.id === d.product);
      this.lineEditorMode.set('edit');
      this.editingLineId.set(null);
      this.editingDraftTempId.set(d.tempId);
      this.lineForm.patchValue(
        {
          id: null,
          product: d.product,
          cant: d.cant,
          product_price: d.product_price,
          line_sku: d.line_sku,
          line_description: d.line_description,
          line_datasheet: d.line_datasheet,
          delivery_time: d.delivery_time,
          line_warranty: d.line_warranty,
        },
        { emitEvent: false },
      );
      this.productSearchQuery.set(p ? this.productOptionLabel(p) : `#${d.product}`);
      this.productPickerOpen.set(false);
      this.applyQuotationModalReadonlyToForm();
    });
  }

  cancelLineEditorInModal(): void {
    this.resetLineEditor();
  }

  commitLineEditorInModal(): void {
    if (this.quotationModalReadonly() || this.editingQuotationIsApproved()) return;
    if (this.lineForm.invalid) {
      this.lineForm.markAllAsTouched();
      return;
    }
    const v = this.lineForm.getRawValue();
    const qid = this.editingQuotationId();
    const quotationType = this.form.controls.quotation_type.value;
    const fields = this.lineFieldsForApi(
      v.product,
      quotationType,
      v.line_sku ?? '',
      v.line_description ?? '',
      v.line_datasheet ?? '',
      v.delivery_time ?? '',
      v.line_warranty ?? '',
    );

    if (qid == null) {
      const mode = this.lineEditorMode();
      if (mode === 'new') {
        this.draftLines.update((lines) => [
          ...lines,
          {
            tempId: crypto.randomUUID(),
            product: v.product,
            cant: v.cant,
            product_price: v.product_price,
            line_sku: v.line_sku ?? '',
            line_description: v.line_description ?? '',
            line_datasheet: v.line_datasheet ?? '',
            delivery_time: v.delivery_time ?? '',
            line_warranty: v.line_warranty ?? '',
          },
        ]);
      } else if (mode === 'edit') {
        const tid = this.editingDraftTempId();
        if (tid) {
          this.draftLines.update((lines) =>
            lines.map((l) =>
              l.tempId === tid
                ? {
                    ...l,
                    product: v.product,
                    cant: v.cant,
                    product_price: v.product_price,
                    line_sku: v.line_sku ?? '',
                    line_description: v.line_description ?? '',
                    line_datasheet: v.line_datasheet ?? '',
                    delivery_time: v.delivery_time ?? '',
                    line_warranty: v.line_warranty ?? '',
                  }
                : l,
            ),
          );
        }
      }
      this.resetLineEditor();
      return;
    }

    const q = this.quotations().find((x) => x.id === qid);
    if (!q || !this.canEditQuotation(q)) return;

    this.savingLine.set(true);
    this.errorMessage.set(null);
    const lineId = this.editingLineId();
    const payload: Record<string, unknown> = {
      quotation: qid,
      product: v.product,
      cant: v.cant,
      product_price: Number(v.product_price).toFixed(2),
      ...fields,
    };
    const req =
      lineId == null
        ? this.qpApi.create(payload as Partial<QuotationProductRow>)
        : this.qpApi.update(lineId, {
            quotation: qid,
            product: v.product,
            cant: v.cant,
            product_price: Number(v.product_price).toFixed(2),
            ...fields,
          } as Partial<QuotationProductRow>);
    req.subscribe({
      next: () => {
        this.savingLine.set(false);
        this.resetLineEditor();
        this.syncQuotationFinalPriceAfterLinesChange(qid);
      },
      error: (err) => {
        this.savingLine.set(false);
        this.errorMessage.set(this.fmt(err));
      },
    });
  }

  removeServerLineInModal(row: QuotationProductRow): void {
    const q = this.quotations().find((x) => x.id === row.quotation);
    if (!q || !this.canEditQuotation(q) || q.status === 'APROBADA') return;
    if (!window.confirm('¿Eliminar esta línea?')) return;
    this.errorMessage.set(null);
    this.qpApi.delete(row.id).subscribe({
      next: () => this.syncQuotationFinalPriceAfterLinesChange(q.id),
      error: (err) => this.errorMessage.set(this.fmt(err)),
    });
  }

  removeDraftLine(tempId: string): void {
    if (this.quotationModalReadonly()) return;
    this.draftLines.update((lines) => lines.filter((l) => l.tempId !== tempId));
  }

  draftLineSku(d: DraftQuotationLine): string {
    const t = d.line_sku.trim();
    if (t) return t;
    const p = this.productsCatalog().find((x) => x.id === d.product);
    return p?.sku ?? `#${d.product}`;
  }

  draftLineDescription(d: DraftQuotationLine): string {
    const t = d.line_description.trim();
    if (t) return t;
    const p = this.productsCatalog().find((x) => x.id === d.product);
    return p?.description ?? '—';
  }

  /** Fecha de cotización al guardar una edición (listado, PDF). */
  private quotationEditionDateIso(): string {
    return new Date().toISOString();
  }

  /** PATCH de cotización existente; actualiza `creation_date` salvo que se indique lo contrario. */
  private patchQuotationOnEdit(
    id: number,
    body: Partial<QuotationRow>,
    options?: { touchCreationDate?: boolean },
  ) {
    const payload: Partial<QuotationRow> = { ...body };
    if (options?.touchCreationDate !== false) {
      payload.creation_date = this.quotationEditionDateIso();
    }
    return this.quotationsApi.update(id, payload);
  }

  /** Recalcula subtotal de líneas y persiste `final_price` en la cotización (no editable a mano). */
  private syncQuotationFinalPriceAfterLinesChange(
    quotationId: number,
    options?: { touchCreationDate?: boolean },
  ): void {
    this.qpApi.listByQuotation(quotationId).subscribe({
      next: (qLines) => {
        this.rememberQuotationLines(quotationId, qLines);
        const row = this.quotations().find((x) => x.id === quotationId);
        if (!row) {
          this.reload();
          return;
        }
        const sub = qLines.reduce((sum, l) => sum + l.cant * Number(l.product_price), 0);
        const net = Math.max(0, sub - Number(row.discount));
        const patch: Partial<QuotationRow> = { final_price: net.toFixed(2) };
        if (
          row.quotation_type === 'VENTA' ||
          row.quotation_type === 'ALQUILER' ||
          row.quotation_type === 'SERVICIO'
        ) {
          const headerDt = this.headerDeliveryTimeForSave(row.quotation_type, '', qLines);
          if (headerDt) patch.delivery_time = headerDt;
        }
        this.patchQuotationOnEdit(
          quotationId,
          patch,
          { touchCreationDate: options?.touchCreationDate ?? true },
        ).subscribe({
          next: () => this.reload(),
          error: () => this.reload(),
        });
      },
      error: () => this.reload(),
    });
  }

  correlativoEditing(): string {
    const id = this.editingQuotationId();
    if (id == null) return '';
    return this.quotations().find((x) => x.id === id)?.correlativo ?? '';
  }

  /** Genera un PDF con la cotización guardada (cabecera, líneas y totales). */
  viewQuotationPdf(row: QuotationRow): void {
    if (this.pdfBusy()) return;
    this.pdfBusy.set(true);
    this.ensureProductsCatalog(
      () => {
        void (async () => {
          try {
            // Cede un frame para que el spinner se pinte antes del armado del PDF.
            await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
            const { blob, filename } = await this.buildQuotationPdfBlob(row);
            this.downloadPdfBlob(blob, filename);
          } catch (e: unknown) {
            this.errorMessage.set(
              e instanceof Error ? e.message : 'No se pudo generar el PDF.',
            );
          } finally {
            this.pdfBusy.set(false);
          }
        })();
      },
      () => this.pdfBusy.set(false),
    );
  }

  /** Abre el modal para enviar la cotización por correo (genera el PDF al confirmar). */
  openSendEmail(row: QuotationRow): void {
    const contactEmail = row.client_contact_detail?.email?.trim() ?? '';
    this.sendEmailQuotation.set(row);
    this.sendEmailError.set(null);
    this.sendEmailSuccess.set(null);
    this.sendEmailForm.reset({
      to: contactEmail,
      cc: '',
      subject: this.defaultQuotationEmailSubject(row.correlativo),
      message: this.defaultQuotationEmailMessage(row.correlativo),
    });
    this.sendEmailOpen.set(true);
  }

  private defaultQuotationEmailSubject(correlativo: string): string {
    return `Cotización ${correlativo} ${this.senderCompanyName()}`;
  }

  sendEmailSubjectPlaceholder(): string {
    const correlativo = this.sendEmailQuotation()?.correlativo?.trim() || '{correlativo}';
    return `Cotizacion ${correlativo} ${this.senderCompanyName() || '{empresa}'}`;
  }

  private senderCompanyName(): string {
    return this.auth.me()?.profile?.company?.name?.trim() || 'Compresores del Perú';
  }

  /** Texto por defecto del cuerpo al abrir el modal de envío. */
  private defaultQuotationEmailMessage(correlativo: string): string {
    return (
      `Estimado cliente,\n\n` +
      `Adjunto nuestra propuesta comercial ${correlativo}, preparada de acuerdo con su requerimiento.\n\n` +
      `Compresores del Perú le brinda el abastecimiento de compresores desde 1 HP hasta 500 HP, repuestos, servicio técnico, alquiler de equipos y asesoría especializada.\n\n` +
      `Si nuestra propuesta es de su conformidad, agradeceremos nos pueda hacer llegar su Orden de Compra, a fin de coordinar de inmediato la atención y entrega de su requerimiento. Asimismo, si necesita asesoría o una visita técnica de cortesía, estamos a su disposición para apoyarlo.`
    );
  }

  /** URL de firma del usuario en sesión (si tiene). */
  senderSignatureUrl(): string | null {
    const url = this.auth.me()?.profile?.signature_url?.trim();
    return url || null;
  }

  /** Nombre para el pie del correo (display name o nombre de sesión). */
  senderEmailDisplayName(): string {
    const fromProfile = this.auth.me()?.profile?.email_display_name?.trim();
    if (fromProfile) return fromProfile;
    return this.auth.displayName() || '';
  }

  openSendEmailFromModal(): void {
    const id = this.editingQuotationId();
    if (id == null) return;
    const row = this.quotations().find((q) => q.id === id);
    if (row) this.openSendEmail(row);
  }

  closeSendEmail(): void {
    if (this.sendEmailBusy()) return;
    this.sendEmailOpen.set(false);
    this.sendEmailQuotation.set(null);
    this.sendEmailError.set(null);
    this.sendEmailSuccess.set(null);
  }

  async submitSendEmail(): Promise<void> {
    const row = this.sendEmailQuotation();
    if (!row) return;
    if (this.sendEmailForm.invalid) {
      this.sendEmailForm.markAllAsTouched();
      this.sendEmailError.set('Revisa los campos del formulario antes de enviar.');
      return;
    }
    const v = this.sendEmailForm.getRawValue();
    const toCheck = this.validateEmailListInput(v.to, 'Destinatario');
    if (toCheck.error) {
      this.sendEmailError.set(toCheck.error);
      return;
    }
    if (toCheck.emails.length === 0) {
      this.sendEmailError.set(
        'Indica al menos un correo destinatario válido (ejemplo: cliente@empresa.com).',
      );
      return;
    }
    const ccCheck = this.validateEmailListInput(v.cc, 'Copia (CC)');
    if (ccCheck.error) {
      this.sendEmailError.set(ccCheck.error);
      return;
    }
    const to = toCheck.emails;
    const cc = ccCheck.emails;
    this.sendEmailBusy.set(true);
    this.sendEmailError.set(null);
    this.sendEmailSuccess.set(null);
    try {
      await this.ensureProductsCatalogAsync();
      const { blob, filename } = await this.buildQuotationPdfBlob(row);
      if (blob.size > 10 * 1024 * 1024) {
        throw new Error('El PDF supera el límite de 10 MB y no se puede adjuntar al correo.');
      }
      const pdf_base64 = await this.blobToBase64(blob);
      const bodies = this.buildQuotationEmailBodies(v.message.trim());
      const signatureUrl = this.senderSignatureUrl();
      const res = await firstValueFrom(
        this.quotationsApi.sendEmail(row.id, {
          to,
          cc: cc.length ? cc : [],
          subject: v.subject.trim() || this.defaultQuotationEmailSubject(row.correlativo),
          message: bodies.message,
          html_message: bodies.html_message,
          pdf_base64,
          pdf_filename: filename,
          ...(signatureUrl ? { signature_url: signatureUrl } : {}),
        }),
      );
      const status = (res.status ?? '').toString().toLowerCase();
      if (/error|fail|invalid|denied|reject/.test(status)) {
        this.sendEmailError.set(
          `No se pudo enviar el correo: el servidor respondió con estado «${res.status}». Revisa la configuración SMTP de la empresa.`,
        );
        return;
      }
      const recipients = (res.to?.length ? res.to : to).join(', ');
      const ccLabel =
        (res.cc?.length ?? 0) > 0
          ? ` Copia (CC): ${res.cc!.join(', ')}.`
          : cc.length > 0
            ? ` Copia (CC): ${cc.join(', ')}.`
            : '';
      this.sendEmailSuccess.set(
        `Correo enviado correctamente a ${recipients}.${ccLabel} El PDF de la cotización ${row.correlativo} fue adjuntado.`,
      );
    } catch (e: unknown) {
      this.sendEmailError.set(this.formatSendEmailError(e, row.id));
    } finally {
      this.sendEmailBusy.set(false);
    }
  }

  /**
   * Cuerpo del correo en texto plano + HTML (tablas + CID para Outlook).
   * Las imágenes van como cid:; el backend las adjunta inline. No usar data:image ni URL en el HTML.
   */
  private buildQuotationEmailBodies(message: string): {
    message: string;
    html_message: string;
  } {
    const body = message.trim();
    const name = this.senderEmailDisplayName();
    const sig = this.senderSignatureUrl();

    let plain = body;
    if (name) plain += `\n\n${name}`;

    const bodyHtml = this.plainTextToHtml(body);
    const signatureHtml = sig
      ? `<tr><td style="padding-top:16px;">` +
        `<img src="cid:firma_vendedor" alt="Firma" width="420" border="0" ` +
        `style="display:block;border:0;outline:none;text-decoration:none;width:420px;max-width:100%;height:auto;" />` +
        `</td></tr>`
      : '';

    const html =
      `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="border-collapse:collapse;">` +
      `<tr><td style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5;color:#222222;">${bodyHtml}</td></tr>` +
      signatureHtml +
      `</table>`;

    return { message: plain, html_message: html };
  }

  private plainTextToHtml(text: string): string {
    return this.escapeHtml(text).replace(/\r\n|\r|\n/g, '<br/>');
  }

  private escapeHtml(s: string): string {
    return s
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  private ensureProductsCatalogAsync(): Promise<void> {
    if (this.productsCatalog().length > 0) return Promise.resolve();
    return firstValueFrom(this.productService.list()).then((rows) => {
      this.productsCatalog.set(rows);
      this.productsCatalogLoading.set(false);
    });
  }

  /** Separa tokens y valida formato; no descarta direcciones inválidas en silencio. */
  private validateEmailListInput(
    raw: string,
    fieldLabel: string,
  ): { emails: string[]; error: string | null } {
    const tokens = raw
      .split(/[,;]+/)
      .flatMap((part) => part.trim().split(/\s+/))
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (tokens.length === 0) {
      return { emails: [], error: null };
    }
    const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    const invalid = tokens.filter((t) => !emailRe.test(t));
    if (invalid.length > 0) {
      return {
        emails: [],
        error: `${fieldLabel}: dirección de correo inválida (${invalid.join(', ')}). Usa el formato nombre@dominio.com.`,
      };
    }
    return { emails: tokens, error: null };
  }

  private blobToBase64(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = reader.result;
        if (typeof result !== 'string') {
          reject(new Error('No se pudo codificar el PDF para adjuntarlo al correo.'));
          return;
        }
        const comma = result.indexOf(',');
        resolve(comma >= 0 ? result.slice(comma + 1) : result);
      };
      reader.onerror = () => reject(new Error('No se pudo leer el PDF para adjuntarlo al correo.'));
      reader.readAsDataURL(blob);
    });
  }

  private formatSendEmailError(err: unknown, quotationId?: number): string {
    if (err instanceof HttpErrorResponse) {
      const parsed = this.parseSendEmailHttpError(err);
      const lines = [
        `[Enviar cotización] HTTP ${err.status} ${err.statusText || ''}`.trim(),
        quotationId != null ? `Cotización: ${quotationId}` : null,
        err.url ? `URL: ${err.url}` : null,
        `Motivo: ${parsed.message}`,
        parsed.fields.length ? `Campos:\n  - ${parsed.fields.join('\n  - ')}` : null,
      ].filter((line): line is string => !!line);
      console.error(lines.join('\n'), err.error);
      return this.explainSendEmailFailure(err.status, parsed.message, parsed.fields);
    }
    if (err instanceof Error) {
      console.error('[Enviar cotización] Error local (antes de llamar al API):', err.message, err);
      return `No se pudo enviar el correo. ${err.message}`;
    }
    console.error('[Enviar cotización] Error desconocido:', err);
    return 'No se pudo enviar el correo por un error desconocido. Intenta de nuevo o contacta a un administrador.';
  }

  /** Mensaje claro para el usuario según HTTP / texto del backend. */
  private explainSendEmailFailure(status: number, rawMessage: string, fields: string[]): string {
    const msg = (rawMessage || '').trim();
    const hay = `${msg} ${fields.join(' ')}`.toLowerCase();

    if (status === 0) {
      return 'No se pudo enviar el correo: el servidor no responde o no hay conexión a internet. Verifica tu red e intenta de nuevo.';
    }
    if (status === 408 || status === 504) {
      return 'No se pudo enviar el correo: el servidor tardó demasiado en responder (tiempo de espera agotado). Intenta de nuevo en unos minutos.';
    }
    if (status === 401) {
      return 'No se pudo enviar el correo: tu sesión expiró o no estás autenticado. Vuelve a iniciar sesión e intenta otra vez.';
    }
    if (status === 403) {
      return 'No se pudo enviar el correo: no tienes permiso para enviar esta cotización.';
    }
    if (status === 404) {
      return 'No se pudo enviar el correo: la cotización no existe o ya no está disponible.';
    }
    if (status === 413 || /too big|requestdatatobig|exced|demasiado grande|payload/i.test(hay)) {
      return 'No se pudo enviar el correo: el PDF es demasiado grande para el servidor. Prueba con una cotización más liviana o pide subir el límite de subida.';
    }
    if (status === 502 || status === 503) {
      return (
        'No se pudo enviar el correo: falló la conexión con el servidor de correo (SMTP). ' +
        'Revisa en Empresas → Correo SMTP que el host, puerto y credenciales sean correctos y que esté activo.'
      );
    }
    if (/inactivo|not active|is_active/i.test(hay)) {
      return (
        'No se pudo enviar el correo: el SMTP de la empresa está inactivo. ' +
        'Un administrador debe activarlo en Empresas → Correo SMTP (o reenviar la prueba de correo).'
      );
    }
    if (
      /invalid.*(email|address|recipient|to|cc)|dirección.*(inválid|incorrect)|malformed|not a valid/i.test(
        hay,
      )
    ) {
      return `No se pudo enviar el correo: hay una dirección de correo inválida. ${msg || 'Revisa destinatario y copia (CC).'}`;
    }
    if (
      /recipient.*(refus|reject|invalid)|user unknown|mailbox unavailable|does not exist|relay access denied|550|551|553|554/i.test(
        hay,
      )
    ) {
      return `No se pudo enviar el correo: el servidor rechazó el destinatario (dirección inexistente o no permitida). ${msg}`;
    }
    if (
      /auth|credential|password|login|535|username|usuario|contraseña/i.test(hay)
    ) {
      return (
        'No se pudo enviar el correo: falló la autenticación SMTP (usuario o contraseña incorrectos). ' +
        'Revisa la configuración en Empresas → Correo SMTP.'
      );
    }
    if (
      /connection refused|timed? ?out|getaddrinfo|name or service not known|network is unreachable|could not connect|econnrefused|enotfound|smtp.*(connect|server)|host/i.test(
        hay,
      )
    ) {
      return (
        'No se pudo enviar el correo: el servidor SMTP no responde o el host/puerto son incorrectos. ' +
        'Revisa Empresas → Correo SMTP e intenta una prueba de correo.'
      );
    }
    if (/smtp|mail|correo/i.test(hay) && (status === 400 || status === 500)) {
      return `No se pudo enviar el correo. ${msg} Si el problema continúa, revisa Empresas → Correo SMTP.`;
    }
    if (status === 400) {
      const fieldHint = fields.length ? ` Detalle: ${fields.join(' · ')}.` : '';
      return `No se pudo enviar el correo: datos inválidos o SMTP mal configurado.${fieldHint}${msg ? ` ${msg}` : ''}`;
    }
    if (status >= 500) {
      return `No se pudo enviar el correo: error interno del servidor (${status}). ${msg || 'Intenta de nuevo más tarde.'}`;
    }
    if (msg) {
      return `No se pudo enviar el correo. ${msg}`;
    }
    return `No se pudo enviar el correo (error HTTP ${status || 'desconocido'}). Intenta de nuevo o contacta a un administrador.`;
  }

  /** Extrae `detail` y errores por campo típicos de DRF para UI y consola. */
  private parseSendEmailHttpError(err: HttpErrorResponse): { message: string; fields: string[] } {
    const fallback =
      err.status === 0
        ? 'El servidor no responde o no hay conexión.'
        : err.status === 400
          ? 'SMTP no configurado o datos inválidos.'
          : err.message || `Error HTTP ${err.status} al enviar el correo.`;
    const body = err.error;
    if (body == null || body === '') {
      return { message: fallback, fields: [] };
    }
    if (typeof body === 'string') {
      const text = this.stripHtmlErrorText(body);
      return { message: text || fallback, fields: [] };
    }
    if (typeof body !== 'object') {
      return { message: fallback, fields: [] };
    }
    const fields = this.flattenApiErrorFields(body);
    const detail = this.extractApiDetail(body);
    const message = detail || (fields.length ? fields.join(' · ') : fallback);
    return { message, fields };
  }

  private extractApiDetail(body: object): string {
    if (!('detail' in body)) return '';
    const detail = (body as { detail: unknown }).detail;
    if (typeof detail === 'string') return detail.trim();
    if (Array.isArray(detail)) {
      return detail
        .map((item) => (typeof item === 'string' ? item : JSON.stringify(item)))
        .filter((s) => s.length > 0)
        .join(' · ');
    }
    if (detail && typeof detail === 'object') {
      return this.flattenApiErrorFields(detail).join(' · ');
    }
    return '';
  }

  private flattenApiErrorFields(value: unknown, prefix = ''): string[] {
    if (value == null) return [];
    if (typeof value === 'string') {
      const text = value.trim();
      if (!text) return [];
      return [prefix ? `${prefix}: ${text}` : text];
    }
    if (typeof value === 'number' || typeof value === 'boolean') {
      return [prefix ? `${prefix}: ${String(value)}` : String(value)];
    }
    if (Array.isArray(value)) {
      return value.flatMap((item) => this.flattenApiErrorFields(item, prefix));
    }
    if (typeof value === 'object') {
      return Object.entries(value as Record<string, unknown>).flatMap(([key, nested]) => {
        if (key === 'detail') return [];
        const next = prefix ? `${prefix}.${key}` : key;
        return this.flattenApiErrorFields(nested, next);
      });
    }
    return [];
  }

  private stripHtmlErrorText(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) return '';
    const withoutTags = trimmed.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    return withoutTags.slice(0, 400);
  }

  /** Construye el PDF de la cotización como Blob (sin descargar). */
  private async buildQuotationPdfBlob(
    row: QuotationRow,
  ): Promise<{ blob: Blob; filename: string }> {
    await this.loadSalesUsersCatalogIfEmpty();
    row = await this.enrichRowContactForPdf(row);
    await this.ensureQuotationLinesAsync(row.id);
    const qpLines = this.linesForQuotationId(row.id);
    const creatorUser = await this.resolveCreatorUserForPdf(row);
    const companyId = this.resolveQuotationPdfCompanyId(row, creatorUser);
    const companyPdf = await this.loadCompanyPdfAssets(companyId);
    const T = brandingToPdfTheme(companyPdf.branding);
    const isServicePdf = this.isServiceQuotationPdf(row);
    const [productImages, creatorIconPng] = await Promise.all([
      isServicePdf
        ? Promise.resolve(new Map<number, string | null>())
        : this.loadProductImageDataUrlsForPdf(qpLines.map((l) => l.product)),
      this.rasterizePdfUserIconSvg(T.primary),
    ]);
    const safeName = row.correlativo.replace(/[^\w.-]+/g, '_');
    const filename = `cotizacion-${safeName}.pdf`;

    if (companyId === COMPRESORES_COMPANY_ID) {
      const heroLine = qpLines.find((l) => !!productImages.get(l.product)) ?? qpLines[0];
      const rawHero =
        isServicePdf || !heroLine ? null : productImages.get(heroLine.product) ?? null;
      const heroCropped = rawHero ? await this.cropImageDataUrlToSquare(rawHero) : null;
      const blob = await this.generateQuotationPdfCompresores(
        row,
        T,
        companyPdf.logoDataUrl,
        productImages,
        heroCropped,
        companyPdf.bankAccounts,
        creatorUser,
        creatorIconPng,
        companyPdf.companyRazonSocial,
        companyPdf.companyRuc,
      );
      return { blob, filename };
    }

    const blob = this.generateQuotationPdf(
      row,
      T,
      companyPdf.logoDataUrl,
      productImages,
      companyPdf.bankAccounts,
      creatorUser,
      creatorIconPng,
      companyPdf.companyRazonSocial,
      companyPdf.companyRuc,
    );
    return { blob, filename };
  }

  /**
   * Si la cotización tiene `client_contact` pero el listado no trajo el nombre,
   * lo resuelve para imprimir «Atención» en el PDF.
   */
  private async enrichRowContactForPdf(row: QuotationRow): Promise<QuotationRow> {
    if (this.quotationClientContactDisplayName(row) !== '—') return row;
    const contactId = row.client_contact;
    if (contactId == null || contactId <= 0 || row.client <= 0) return row;
    const cached = this.quotationClientContacts().find(
      (c) => c.id === contactId && c.client === row.client,
    );
    let contact = cached;
    if (!contact) {
      try {
        const contacts = await firstValueFrom(
          this.clientContactsApi.listForClient(row.client).pipe(catchError(() => of([] as ClientContactRow[]))),
        );
        contact = contacts.find((c) => c.id === contactId);
      } catch {
        contact = undefined;
      }
    }
    if (!contact) return row;
    return {
      ...row,
      client_contact_detail: {
        id: contact.id,
        contact_first_name: contact.contact_first_name ?? '',
        contact_last_name: contact.contact_last_name ?? '',
        nombre: this.contactOptionLabel(contact),
        email: contact.email ?? null,
        phone: contact.phone ?? null,
      },
    };
  }

  /**
   * Antes de armar el PDF, carga el listado de usuarios si el catálogo está vacío.
   * Así otro usuario (p. ej. admin) puede ver correo/teléfono del vendedor cuando el GET por id no los trae.
   */
  private async loadSalesUsersCatalogIfEmpty(): Promise<void> {
    if (this.salesUsersCatalog().length > 0) return;
    try {
      const users = await firstValueFrom(
        this.adminUsersApi.list().pipe(catchError(() => of([] as AdminUser[]))),
      );
      if (users.length > 0) this.mergeSalesUsersIntoCatalog(users);
    } catch {
      /* sin catálogo: el PDF sigue con retrieve + sesión */
    }
  }

  /**
   * Usuario que creó la cotización para el PDF.
   * Prioridad de contacto: `user_detail` de la cotización (API) → GET usuario → catálogo → `/auth/me/`.
   */
  private async resolveCreatorUserForPdf(row: QuotationRow): Promise<AdminUser | null> {
    const id = row.user;
    if (id <= 0) return null;
    const ud = row.user_detail;

    let detail: AdminUser | null = null;
    try {
      detail = await firstValueFrom(this.adminUsersApi.retrieve(id));
    } catch {
      detail = null;
    }
    const cat = this.salesUsersCatalog().find((u) => u.id === id);
    const meUser = this.auth.me()?.user;
    const sameSession = meUser != null && id === meUser.id;

    const email =
      ud?.email?.trim() ||
      detail?.email?.trim() ||
      cat?.email?.trim() ||
      (sameSession ? meUser?.email?.trim() : undefined) ||
      '';
    const cellphone =
      ud?.cellphone?.trim() ||
      detail?.cellphone?.trim() ||
      cat?.cellphone?.trim() ||
      (sameSession ? meUser?.cellphone?.trim() : undefined) ||
      undefined;

    if (!detail && !cat) {
      if (ud) {
        return {
          id: ud.id,
          username: ud.username ?? '',
          email: email || '',
          first_name: ud.first_name ?? '',
          last_name: ud.last_name ?? '',
          cellphone: cellphone ?? ud.cellphone?.trim(),
          is_active: true,
          is_superuser: false,
          profile: null,
        };
      }
      return null;
    }

    const base = detail ?? cat!;
    return {
      ...base,
      email: email || base.email,
      cellphone: cellphone ?? base.cellphone,
    };
  }

  /**
   * Empresa cuyo branding y logo deben usarse en el PDF: FK en cotización, si no la del vendedor, si no la del usuario actual.
   */
  private resolveQuotationPdfCompanyId(row: QuotationRow, creator: AdminUser | null): number | null {
    const fromRow = row.company;
    if (fromRow != null && fromRow > 0) return fromRow;
    const fromCreator = creator?.profile?.company?.id;
    if (fromCreator != null && fromCreator > 0) return fromCreator;
    const me = this.auth.me()?.profile?.company?.id;
    if (me != null && me > 0) return me;
    return null;
  }

  /** Convierte el SVG del icono usuario a PNG (data URL) para `addImage` en jsPDF. */
  private rasterizePdfUserIconSvg(primary: [number, number, number]): Promise<string | null> {
    const [r, g, b] = primary;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none">
  <circle cx="12" cy="8" r="4" stroke="rgb(${r},${g},${b})" stroke-width="1.75" stroke-linecap="round"/>
  <path d="M4 20c0-3.5 3.5-6 8-6s8 2.5 8 6" stroke="rgb(${r},${g},${b})" stroke-width="1.75" stroke-linecap="round"/>
</svg>`;
    return new Promise((resolve) => {
      if (typeof document === 'undefined') {
        resolve(null);
        return;
      }
      const img = new Image();
      const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      img.onload = () => {
        const canvas = document.createElement('canvas');
        const size = 128;
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          URL.revokeObjectURL(url);
          resolve(null);
          return;
        }
        ctx.drawImage(img, 0, 0, size, size);
        URL.revokeObjectURL(url);
        resolve(canvas.toDataURL('image/png'));
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        resolve(null);
      };
      img.src = url;
    });
  }

  private roleLabelPdf(role: UserRole): string {
    const labels: Record<UserRole, string> = {
      ALMACEN: 'Área: Almacén',
      VENTAS: 'Área: Ventas',
      LOGISTICA: 'Área: Logística',
      SERVICIOS: 'Área: Servicios',
      ADMIN: 'Área: Administración',
      TECNICO: 'Área: Técnico',
    };
    return labels[role] ?? role;
  }

  /** Desde el modal abierto (ver o editar cotización ya guardada). */
  viewQuotationPdfFromModal(): void {
    const id = this.editingQuotationId();
    if (id == null) return;
    const row = this.quotations().find((x) => x.id === id);
    if (!row) return;
    this.viewQuotationPdf(row);
  }

  /**
   * Logo (`logo` API o `public/branding/`), cuentas bancarias, RUC/nombre empresa y paleta (`branding`).
   */
  /** Líneas de domicilio / razón social / RUC bajo el bloque logo+nombre (membrete PDF). */
  private companyPdfDetailLinesFromCompany(co: Company, companyRuc: string): string[] {
    const lines: string[] = [];
    if (co.address?.trim()) lines.push(co.address.trim());
    if (co.district?.trim()) lines.push(co.district.trim());
    if (co.legal_name?.trim()) lines.push(co.legal_name.trim());
    if (companyRuc) lines.push(`RUC: ${companyRuc}`);
    return lines;
  }

  private async loadCompanyPdfAssets(companyId: number | null): Promise<{
    logoDataUrl: string | null;
    bankAccounts: string;
    branding: CompanyBranding;
    companyRuc: string;
    companyName: string;
    /** Razón social para PDF: `legal_name` o `name`. */
    companyRazonSocial: string;
    companyTagline: string;
    companyDetailLines: string[];
  }> {
    let bankAccounts = '';
    let branding: CompanyBranding = { ...DEFAULT_COMPANY_BRANDING };
    let companyRuc = '';
    let companyName = '';
    let companyRazonSocial = '';
    let companyTagline = '';
    let companyDetailLines: string[] = [];
    if (companyId != null && companyId > 0) {
      try {
        const co = await firstValueFrom(this.companyApi.retrieve(companyId));
        bankAccounts = co.bank_accounts?.trim() ?? '';
        companyRuc = co.ruc?.trim() ?? '';
        companyName = co.name?.trim() ?? '';
        companyRazonSocial = (co.legal_name?.trim() || co.name?.trim() || '').trim();
        companyDetailLines = this.companyPdfDetailLinesFromCompany(co, companyRuc);
        const ext = co.branding?.extensions;
        if (ext && typeof ext['pdf_tagline'] === 'string' && ext['pdf_tagline'].trim()) {
          companyTagline = ext['pdf_tagline'].trim();
        }
        if (co.branding) branding = { ...DEFAULT_COMPANY_BRANDING, ...co.branding };
        if (co.logo?.trim()) {
          const fromUrl = await this.blobUrlToDataUrl(co.logo.trim());
          if (fromUrl) {
            return {
              logoDataUrl: fromUrl,
              bankAccounts,
              branding,
              companyRuc,
              companyName,
              companyRazonSocial,
              companyTagline,
              companyDetailLines,
            };
          }
        }
      } catch {
        /* continuar con logo local */
      }
    }
    const paths = ['/branding/company-logo.png', '/branding/company-logo.jpg'];
    for (const p of paths) {
      try {
        const blob = await firstValueFrom(this.http.get(p, { responseType: 'blob' }));
        if (blob.size === 0) continue;
        const logoDataUrl = await this.blobToDataUrl(blob);
        return {
          logoDataUrl,
          bankAccounts,
          branding,
          companyRuc,
          companyName,
          companyRazonSocial,
          companyTagline,
          companyDetailLines,
        };
      } catch {
        continue;
      }
    }
    return {
      logoDataUrl: null,
      bankAccounts,
      branding,
      companyRuc,
      companyName,
      companyRazonSocial,
      companyTagline,
      companyDetailLines,
    };
  }

  private blobToDataUrl(blob: Blob): Promise<string | null> {
    return new Promise((resolve) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result as string);
      r.onerror = () => resolve(null);
      r.readAsDataURL(blob);
    });
  }

  /** Descarga la imagen del logo (p. ej. Cloudinary) para incrustarla en el PDF. */
  private async blobUrlToDataUrl(imageUrl: string): Promise<string | null> {
    try {
      const res = await fetch(imageUrl, { mode: 'cors', credentials: 'omit', cache: 'no-store' });
      if (!res.ok) return null;
      const blob = await res.blob();
      if (blob.size === 0) return null;
      return await this.blobToDataUrl(blob);
    } catch {
      return null;
    }
  }

  /** Imagen principal por producto (data URL) para el PDF. */
  private async loadProductImageDataUrlsForPdf(productIds: number[]): Promise<Map<number, string | null>> {
    const map = new Map<number, string | null>();
    const unique = [...new Set(productIds.filter((id) => id > 0))];
    if (!unique.length) return map;
    try {
      const all = await firstValueFrom(this.productImageApi.list());
      for (const pid of unique) {
        const imgs = all.filter((i) => i.product === pid && i.url?.trim());
        const pick = imgs.find((i) => i.primary) ?? imgs[0];
        if (!pick) {
          map.set(pid, null);
          continue;
        }
        map.set(pid, await this.blobUrlToDataUrl(pick.url));
      }
    } catch {
      for (const pid of unique) map.set(pid, null);
    }
    return map;
  }

  /**
   * Ficha técnica efectiva para el PDF.
   * `line_datasheet === null` → sin ficha; si el producto no tiene ficha en catálogo, tampoco.
   */
  private lineDatasheetForPdf(line: QuotationProductRow): string {
    if (line.line_datasheet === null) return '';
    const fromLine = line.line_datasheet?.trim() ?? '';
    if (fromLine) return fromLine;
    const p = this.productsCatalog().find((x) => x.id === line.product);
    const fromProduct = p?.datasheet;
    if (fromProduct == null) return '';
    return fromProduct.trim();
  }

  private hasLineDatasheetForPdf(line: QuotationProductRow): boolean {
    return !!this.lineDatasheetForPdf(line).trim();
  }

  /** Garantía de línea (override) o catálogo. */
  private lineWarrantyForPdf(line: QuotationProductRow): string {
    const fromLine = line.line_warranty?.trim();
    if (fromLine) return fromLine;
    const p = this.productsCatalog().find((x) => x.id === line.product);
    return this.productWarrantyFromCatalog(p);
  }

  /** Puntúa un plazo de texto libre (mayor = más largo; usa el número más alto del texto). */
  private deliveryTimeSortScore(text: string): number {
    const matches = text.match(/\d+/g);
    if (!matches?.length) return text.length;
    return Math.max(...matches.map((m) => Number(m)));
  }

  private pickLongestDeliveryTimeText(values: string[]): string {
    if (!values.length) return '';
    let best = values[0];
    let bestScore = this.deliveryTimeSortScore(best);
    for (let i = 1; i < values.length; i++) {
      const v = values[i];
      const score = this.deliveryTimeSortScore(v);
      if (score > bestScore || (score === bestScore && v.length > best.length)) {
        best = v;
        bestScore = score;
      }
    }
    return best;
  }

  /** Plazo de cabecera en API: el más largo entre líneas de producto. */
  private headerDeliveryTimeForSave(
    _quotationType: QuotationType,
    _headerInput: string,
    lines: Array<{ delivery_time?: string | null }>,
  ): string {
    const fromLines = lines.map((l) => (l.delivery_time ?? '').trim()).filter((s) => s.length > 0);
    return this.pickLongestDeliveryTimeText(fromLines);
  }

  private lineDeliveryTimeForPdf(line: QuotationProductRow): string {
    return (line.delivery_time ?? '').trim();
  }

  /** Plazo de entrega mostrado bajo el nombre del ítem en la tabla de precios. */
  private lineDeliveryTimeLabelUnderItemPdf(line: QuotationProductRow, row: QuotationRow): string {
    const dt = this.lineDeliveryTimeForPdf(line);
    if (!dt) return '';
    const s = String(dt).trim();
    if (!s || s === '0') return 'TIEMPO DE ENTREGA: STOCK INMEDIATO';
    if (/^\d+$/.test(s)) {
      const n = Number(s);
      if (n === 0) return 'TIEMPO DE ENTREGA: STOCK INMEDIATO';
      return `TIEMPO DE ENTREGA: ${n} DIA(s)`;
    }
    return `TIEMPO DE ENTREGA: ${s.toUpperCase()}`;
  }

  /**
   * Dibuja descripción + plazo de entrega.
   * Con `emphasizeDelivery` el plazo va en negrita y color de énfasis (Compresores del Perú).
   */
  private drawPdfItemDescriptionWithDeliveryTime(
    doc: jsPDF,
    left: number,
    textW: number,
    startY: number,
    maxY: number,
    main: string,
    deliveryLabel: string,
    T: PdfQuotationTheme,
    emphasizeDelivery = false,
  ): number {
    let cy = startY;
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(...T.totalBar);
    doc.setFontSize(8.5);
    for (const ml of doc.splitTextToSize(main, textW)) {
      if (cy > maxY) break;
      doc.text(ml, left, cy);
      cy += 4.1;
    }
    if (deliveryLabel) {
      cy += emphasizeDelivery ? 1.4 : 0.5;
      if (cy <= maxY) {
        doc.setFont('helvetica', emphasizeDelivery ? 'bold' : 'normal');
        doc.setFontSize(emphasizeDelivery ? PDF_DELIVERY_EMPHASIS_FONT_SIZE : 6.5);
        doc.setTextColor(...(emphasizeDelivery ? T.totalBar : T.textCaption));
        for (const dl of doc.splitTextToSize(deliveryLabel, textW)) {
          if (cy > maxY) break;
          doc.text(dl, left, cy);
          cy += emphasizeDelivery ? PDF_DELIVERY_EMPHASIS_LINE_H : 3.2;
        }
      }
    }
    return cy;
  }

  /** Altura mínima de celda de descripción (solo nombre + plazo de entrega). */
  private estimatePdfPriceDescWithDeliveryHeight(
    doc: jsPDF,
    line: QuotationProductRow,
    row: QuotationRow,
    descColWidthMm: number,
  ): number {
    const padV = 3;
    const innerW = Math.max(18, descColWidthMm - 4);
    const main = this.displayLineDescription(line, row);
    const dtLabel = this.lineDeliveryTimeLabelUnderItemPdf(line, row);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8.5);
    const mainLines = doc.splitTextToSize(main, innerW).length;
    let h = padV + 3.3 + mainLines * 4.1 + padV;
    if (dtLabel) {
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(PDF_DELIVERY_EMPHASIS_FONT_SIZE);
      const dtLines = doc.splitTextToSize(dtLabel, innerW).length;
      h += 1.4 + dtLines * PDF_DELIVERY_EMPHASIS_LINE_H;
    }
    return h;
  }

  /** Tamaño de la foto de producto en PDF (debajo de la ficha); ancho máx. ~ancho de celda. */
  private pdfDescImageDisplayMm(
    doc: jsPDF,
    dataUrl: string,
    cellInnerW: number,
  ): { w: number; h: number } {
    const maxW = Math.min(54, Math.max(28, cellInnerW));
    const maxH = 38;
    try {
      const p = doc.getImageProperties(dataUrl);
      const s = Math.min(maxW / p.width, maxH / p.height);
      return { w: p.width * s, h: p.height * s };
    } catch {
      return { w: maxW, h: maxH * 0.55 };
    }
  }

  private estimatePdfDescCellHeight(
    doc: jsPDF,
    line: QuotationProductRow,
    descColWidthMm: number,
    productImages: Map<number, string | null>,
    T: PdfQuotationTheme,
    row: QuotationRow,
  ): number {
    const padV = 3.5;
    const servicePdf = this.isServiceQuotationPdf(row);
    const hasImg = !servicePdf && !!productImages.get(line.product);
    const innerW = Math.max(18, descColWidthMm - 4);
    const main = this.displayLineDescription(line, row);
    const dtLabel = this.lineDeliveryTimeLabelUnderItemPdf(line, row);
    const ds = servicePdf ? '' : this.lineDatasheetForPdf(line);
    const hasDs = !servicePdf && this.hasLineDatasheetForPdf(line);
    const gw = servicePdf ? '' : this.lineWarrantyForPdf(line);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8.5);
    const mainLines = doc.splitTextToSize(main, innerW).length;
    /** Alineado con `didDrawCell`: padding + offset a primera línea + cuerpo + padding. */
    let h = padV + 3.3 + mainLines * 4.1 + padV;
    if (dtLabel) {
      doc.setFontSize(6.5);
      const dtLines = doc.splitTextToSize(dtLabel, innerW).length;
      doc.setFont('helvetica', 'normal');
      h += 1.5 + dtLines * 3.2;
    }
    if (hasDs) {
      doc.setFont('times', 'italic');
      doc.setFontSize(7);
      const dsLines = doc.splitTextToSize(ds, innerW).length;
      doc.setFont('helvetica', 'normal');
      h += 1.2 + 4 + dsLines * 3.5;
    }
    if (gw) {
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(7);
      const gaLines = doc.splitTextToSize(`GARANTIA: ${gw}`.toUpperCase(), innerW).length;
      doc.setFont('helvetica', 'normal');
      h += (hasDs ? 2 : 1.2) + gaLines * 3.5;
    }
    if (hasImg) {
      const url = productImages.get(line.product);
      const { h: imgH } = url
        ? this.pdfDescImageDisplayMm(doc, url, innerW)
        : { h: 34 };
      /** Espacio imagen + leyenda *Imagen referencial*. */
      h += 3 + imgH + 1.8 + 3.6;
    }
    /** Margen extra para redondeos de línea y que AutoTable no subestime la altura. */
    return Math.max(h, 16) + T.pdfDescExtraPadding + 2;
  }

  /**
   * jsPDF-AutoTable usa `row.index === -1` en la fila continuación al partir una fila entre páginas.
   * El índice de línea de producto se obtiene desde la 1.ª columna (# ítem).
   */
  private resolveQuotationPdfProductLineIndex(
    row: Pick<AutoTableRow, 'index' | 'raw'>,
    nProductRows: number,
  ): number | null {
    const ri = row.index;
    if (ri >= 0 && ri < nProductRows) return ri;
    if (ri === -1 && Array.isArray(row.raw) && row.raw.length > 0) {
      const num = parseInt(String(row.raw[0]), 10);
      if (Number.isFinite(num) && num >= 1 && num <= nProductRows) return num - 1;
    }
    return null;
  }

  /** Cuentas bancarias de la empresa (campo `bank_accounts`); encima del bloque «Elaborado por». */
  private drawPdfBankAccountsSection(
    doc: jsPDF,
    pageW: number,
    margin: number,
    tableInnerW: number,
    yStart: number,
    bankAccounts: string,
    T: PdfQuotationTheme,
  ): number {
    const text = bankAccounts?.trim();
    if (!text) return yStart;

    let y = yStart + 8;
    const pageH = doc.internal.pageSize.getHeight();
    const ensureSpace = (need: number) => {
      if (y + need > pageH - 18) {
        doc.addPage();
        y = margin + 8;
      }
    };

    doc.setDrawColor(...T.border);
    doc.setLineWidth(0.2);
    ensureSpace(12);
    doc.line(margin, y - 2, pageW - margin, y - 2);
    y += 4;

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.5);
    doc.setTextColor(...T.primary);
    doc.text('Cuentas bancarias', margin, y);
    y += 5;
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8);
    doc.setTextColor(...T.textBody);

    const paragraphs = text.split(/\r?\n/);
    for (const para of paragraphs) {
      const trimmed = para.trim();
      if (!trimmed) {
        y += 2;
        continue;
      }
      const lines = doc.splitTextToSize(trimmed, tableInnerW);
      for (const line of lines) {
        ensureSpace(5);
        doc.text(line, margin, y);
        y += 4.1;
      }
      y += 1;
    }
    return y;
  }

  /**
   * Pie centrado: usuario que creó la cotización e icono (SVG rasterizado).
   * Salta de página si no cabe encima del texto legal.
   */
  private drawPdfQuotationCreatorFooter(
    doc: jsPDF,
    pageW: number,
    margin: number,
    yStart: number,
    row: QuotationRow,
    creator: AdminUser | null,
    creatorIconPng: string | null,
    T: PdfQuotationTheme,
  ): number {
    let y = yStart + 10;
    const pageH = doc.internal.pageSize.getHeight();
    const reserveBottom = 22;
    const blockMin = 48;
    if (y + blockMin > pageH - reserveBottom) {
      doc.addPage();
      y = margin + 8;
    }

    const cx = pageW / 2;
    doc.setDrawColor(...T.border);
    doc.setLineWidth(0.2);
    doc.line(margin + 28, y, pageW - margin - 28, y);
    y += 9;

    const iconMm = 11;
    if (creatorIconPng) {
      try {
        doc.addImage(creatorIconPng, 'PNG', cx - iconMm / 2, y, iconMm, iconMm);
      } catch {
        /* icono opcional */
      }
      y += iconMm + 5;
    } else {
      y += 2;
    }

    const tableInnerW = pageW - 2 * margin;

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8);
    doc.setTextColor(...T.primary);
    doc.text('Elaborado por', cx, y, { align: 'center' });
    y += 5;

    const displayName =
      creator != null
        ? this.sellerDisplay(creator)
        : row.user > 0
          ? this.asesorDisplayFromRow(row)
          : '—';
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(11);
    doc.setTextColor(0, 0, 0);
    for (const line of doc.splitTextToSize(displayName, tableInnerW - 8)) {
      doc.text(line, cx, y, { align: 'center' });
      y += 5;
    }
    y += 1;

    const emailStr =
      creator?.email?.trim() || row.user_detail?.email?.trim() || '—';
    const phoneStr =
      creator?.cellphone?.trim() || row.user_detail?.cellphone?.trim() || '—';

    const footerDetailMuted = (text: string) => {
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8);
      doc.setTextColor(...T.muted);
      for (const line of doc.splitTextToSize(text, tableInnerW - 8)) {
        doc.text(line, cx, y, { align: 'center' });
        y += 4.2;
      }
    };
    footerDetailMuted(emailStr);
    y += 2;
    footerDetailMuted(phoneStr);
    y += 2;

    const role = creator?.profile?.role;
    if (role) {
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8);
      doc.setTextColor(...T.muted);
      doc.text(this.roleLabelPdf(role), cx, y, { align: 'center' });
      y += 4.5;
    }

    return y;
  }

  /** Fecha larga alineada al estilo carta comercial (es-PE). */
  private formatQuotationPdfHeaderDate(iso: string | undefined): string {
    if (!iso) return 'Lima, —';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return 'Lima, —';
    return `Lima, ${d.toLocaleDateString('es-PE', { day: 'numeric', month: 'long', year: 'numeric' })}`;
  }

  /**
   * Membrete: logo izquierda (más grande); derecha «COTIZACIÓN N°» y fecha.
   * Razón social y RUC van en «Datos de comercializador» más abajo.
   */
  private drawPdfQuotationLetterhead(
    doc: jsPDF,
    T: PdfQuotationTheme,
    margin: number,
    pageW: number,
    logoDataUrl: string | null,
    correlativo: string,
    creationDateIso: string | undefined,
  ): number {
    const yTop = margin + 3;
    let logoW = 0;
    let logoH = 0;
    if (logoDataUrl) {
      try {
        const fmt: 'PNG' | 'JPEG' = logoDataUrl.includes('image/jpeg') ? 'JPEG' : 'PNG';
        const props = doc.getImageProperties(logoDataUrl);
        const maxW = 70;
        const maxH = 30;
        const scale = Math.min(maxW / props.width, maxH / props.height);
        logoW = props.width * scale;
        logoH = props.height * scale;
        doc.addImage(logoDataUrl, fmt, margin, yTop, logoW, logoH);
      } catch {
        logoW = 0;
        logoH = 0;
      }
    }

    const rx = pageW - margin;
    let ry = yTop + 2;
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10.5);
    doc.setTextColor(...T.primary);
    doc.text(`COTIZACIÓN N° ${correlativo}`, rx, ry, { align: 'right' });
    ry += 5.5;
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    doc.setTextColor(...T.muted);
    doc.text(this.formatQuotationPdfHeaderDate(creationDateIso), rx, ry, { align: 'right' });

    const yLeft = yTop + logoH;
    return Math.max(yLeft, ry + 2) + 6;
  }

  /**
   * Altura (Y) desde la cual puede empezar el contenido bajo el membrete,
   * sin dibujar nada todavía. Se usa para layouts donde el membrete se dibuja
   * al final en todas las páginas (evita duplicación y permite repetir header).
   */
  private estimatePdfQuotationLetterheadBottomY(
    doc: jsPDF,
    margin: number,
    pageW: number,
    logoDataUrl: string | null,
  ): number {
    const yTop = margin + 3;
    let logoH = 0;
    if (logoDataUrl) {
      try {
        const props = doc.getImageProperties(logoDataUrl);
        const maxW = 70;
        const maxH = 30;
        const scale = Math.min(maxW / props.width, maxH / props.height);
        logoH = props.height * scale;
      } catch {
        logoH = 0;
      }
    }
    const rightBlockBottomY = yTop + 2 + 5.5 + 2;
    const yLeft = yTop + logoH;
    return Math.max(yLeft, rightBlockBottomY) + 6;
  }

  private pdfHeroImageDisplayMm(
    doc: jsPDF,
    dataUrl: string,
    maxW: number,
    maxH: number,
  ): { w: number; h: number } {
    try {
      const real = this.imageSizeFromDataUrl(dataUrl);
      const p = real ?? doc.getImageProperties(dataUrl);
      /**
       * `getImageProperties()` retorna dimensiones en px.
       * Para respetar el “tamaño original” (sin sensación de estirado),
       * convertimos px → mm asumiendo 96 DPI (web estándar): 1px ≈ 0.264583 mm.
       * Luego escalamos SOLO si excede el espacio disponible (sin upscaling).
       */
      const pxToMm = 0.264583;
      const w0 = p.width * pxToMm;
      const h0 = p.height * pxToMm;
      const s = Math.min(1, maxW / w0, maxH / h0);
      return { w: w0 * s, h: h0 * s };
    } catch {
      // Fallback conservador (sin forzar ancho completo).
      const w = Math.min(maxW, 120);
      const h = Math.min(maxH, 60);
      return { w, h };
    }
  }

  private pdfImageDisplayMmFromDataUrl(
    doc: jsPDF,
    dataUrl: string,
    maxW: number,
    maxH: number,
  ): { w: number; h: number } {
    try {
      const real = this.imageSizeFromDataUrl(dataUrl);
      const p = real ?? doc.getImageProperties(dataUrl);
      const pxToMm = 0.264583; // 96 DPI
      const w0 = p.width * pxToMm;
      const h0 = p.height * pxToMm;
      const s = Math.min(1, maxW / w0, maxH / h0);
      return { w: w0 * s, h: h0 * s };
    } catch {
      return { w: Math.min(maxW, 80), h: Math.min(maxH, 40) };
    }
  }

  private imageSizeFromDataUrl(dataUrl: string): { width: number; height: number } | null {
    try {
      const m = /^data:image\/(png|jpeg|jpg);base64,(.+)$/i.exec(dataUrl.trim());
      if (!m) return null;
      const kind = m[1].toLowerCase();
      const b64 = m[2];
      const bin = atob(b64);
      const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i) & 0xff;

      const be32 = (o: number) =>
        (u8[o] << 24) | (u8[o + 1] << 16) | (u8[o + 2] << 8) | u8[o + 3];
      const be16 = (o: number) => (u8[o] << 8) | u8[o + 1];

      if (kind === 'png') {
        if (u8.length < 24) return null;
        // PNG signature 89 50 4E 47 0D 0A 1A 0A
        if (
          u8[0] !== 0x89 ||
          u8[1] !== 0x50 ||
          u8[2] !== 0x4e ||
          u8[3] !== 0x47 ||
          u8[4] !== 0x0d ||
          u8[5] !== 0x0a ||
          u8[6] !== 0x1a ||
          u8[7] !== 0x0a
        ) {
          return null;
        }
        const width = be32(16);
        const height = be32(20);
        if (width > 0 && height > 0) return { width, height };
        return null;
      }

      // JPEG: scan SOF marker for dimensions
      if (kind === 'jpeg' || kind === 'jpg') {
        if (u8.length < 4 || u8[0] !== 0xff || u8[1] !== 0xd8) return null;
        let o = 2;
        while (o + 9 < u8.length) {
          if (u8[o] !== 0xff) {
            o++;
            continue;
          }
          const marker = u8[o + 1];
          // standalone markers
          if (marker === 0xd8 || marker === 0xd9) {
            o += 2;
            continue;
          }
          const len = be16(o + 2);
          if (len < 2) return null;
          // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
          const isSof =
            (marker >= 0xc0 && marker <= 0xc3) ||
            (marker >= 0xc5 && marker <= 0xc7) ||
            (marker >= 0xc9 && marker <= 0xcb) ||
            (marker >= 0xcd && marker <= 0xcf);
          if (isSof) {
            const height = be16(o + 5);
            const width = be16(o + 7);
            if (width > 0 && height > 0) return { width, height };
            return null;
          }
          o += 2 + len;
        }
        return null;
      }

      return null;
    } catch {
      return null;
    }
  }

  /** Etiqueta en negrita + valor con posible salto de línea; `colInnerW` es el ancho útil de la columna desde `x`. */
  private pdfPdfBoldLabelParagraphAt(
    doc: jsPDF,
    T: PdfQuotationTheme,
    x: number,
    colInnerW: number,
    y: number,
    label: string,
    value: string,
  ): number {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9);
    doc.setTextColor(...T.totalBar);
    doc.text(label, x, y);
    const lw = doc.getTextWidth(`${label} `);
    doc.setFont('helvetica', 'normal');
    const wrap = Math.max(20, colInnerW - lw);
    const valueLines = doc.splitTextToSize(value, wrap);
    if (valueLines.length === 0) return y + 5;
    doc.text(valueLines[0], x + lw, y);
    let yy = y;
    for (let i = 1; i < valueLines.length; i++) {
      yy += 4.2;
      doc.text(valueLines[i], x + lw, yy);
    }
    return yy + 5;
  }

  /** Límite inferior útil (mm) antes del pie fijo del documento. */
  private quotationPdfMaxContentY(doc: jsPDF, reserveBottomMm: number): number {
    return doc.internal.pageSize.getHeight() - reserveBottomMm;
  }

  /** Página activa (1-based), no confundir con `getNumberOfPages()` (total). */
  private quotationPdfCurrentPageOneBased(doc: jsPDF): number {
    return doc.getCurrentPageInfo().pageNumber;
  }

  /**
   * Como `pdfPdfBoldLabelParagraphAt`, pero evita dibujar fuera de la página:
   * ante falta de espacio abre página nueva y continúa el valor debajo.
   */
  private pdfPdfBoldLabelParagraphAtPageSafe(
    doc: jsPDF,
    T: PdfQuotationTheme,
    margin: number,
    reserveBottomMm: number,
    x: number,
    colInnerW: number,
    y: number,
    label: string,
    value: string,
  ): number {
    const maxY = this.quotationPdfMaxContentY(doc, reserveBottomMm);
    const bumpPage = (yy: number): number => {
      if (yy <= maxY - 6) return yy;
      doc.addPage();
      return margin + 8;
    };

    let cy = bumpPage(y);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9);
    doc.setTextColor(...T.totalBar);
    doc.text(label, x, cy);
    const lw = doc.getTextWidth(`${label} `);
    doc.setFont('helvetica', 'normal');
    const wrap = Math.max(20, colInnerW - lw);
    const valueLines = doc.splitTextToSize(value, wrap);
    if (valueLines.length === 0) return cy + 5;

    doc.text(valueLines[0], x + lw, cy);
    let yy = cy;
    for (let i = 1; i < valueLines.length; i++) {
      yy += 4.2;
      yy = bumpPage(yy);
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(9);
      doc.setTextColor(...T.totalBar);
      doc.text(valueLines[i], x + lw, yy);
    }
    return yy + 5;
  }

  /** Etiqueta en negrita + valor (ancho completo entre márgenes de tabla). */
  private pdfPdfBoldLabelParagraph(
    doc: jsPDF,
    T: PdfQuotationTheme,
    margin: number,
    tableInnerW: number,
    y: number,
    label: string,
    value: string,
  ): number {
    return this.pdfPdfBoldLabelParagraphAt(doc, T, margin, tableInnerW, y, label, value);
  }

  /** Dos columnas 50/50: cliente y comercializador (empresa emisora). */
  private drawPdfQuotationClienteComercializador(
    doc: jsPDF,
    T: PdfQuotationTheme,
    margin: number,
    tableInnerW: number,
    y: number,
    client: ClientRow | undefined,
    commercializerName: string,
    commercializerRuc: string,
    attentionName?: string | null,
  ): number {
    const colGap = 4;
    const colW = (tableInnerW - colGap) / 2;
    const leftX = margin;
    const rightX = margin + colW + colGap;

    const titleY = y;
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    doc.setTextColor(...T.primary);
    doc.text('Datos de cliente', leftX, titleY);
    doc.text('Datos de comercializador', rightX, titleY);

    let leftY = titleY + 6;
    let rightY = titleY + 6;

    leftY = this.pdfPdfBoldLabelParagraphAt(doc, T, leftX, colW, leftY, 'Señores:', client?.name ?? '—');
    const attention = attentionName?.trim();
    if (attention && attention !== '—') {
      leftY = this.pdfPdfBoldLabelParagraphAt(doc, T, leftX, colW, leftY, 'Atención:', attention);
    }
    leftY = this.pdfPdfBoldLabelParagraphAt(
      doc,
      T,
      leftX,
      colW,
      leftY,
      'RUC:',
      client?.ruc?.trim() ? client.ruc : '—',
    );

    rightY = this.pdfPdfBoldLabelParagraphAt(
      doc,
      T,
      rightX,
      colW,
      rightY,
      'Razón social:',
      (commercializerName || '—').trim(),
    );
    rightY = this.pdfPdfBoldLabelParagraphAt(
      doc,
      T,
      rightX,
      colW,
      rightY,
      'RUC:',
      commercializerRuc.trim() ? commercializerRuc : '—',
    );

    return Math.max(leftY, rightY) + 6;
  }

  /** Texto libre de consideraciones comerciales (ancho completo). */
  private drawPdfQuotationConsideracionesComerciales(
    doc: jsPDF,
    T: PdfQuotationTheme,
    margin: number,
    tableInnerW: number,
    y: number,
    conditionsFreeText: string | null | undefined,
    reserveBottom = 22,
    titleFontSize = 9,
    bodyFontSize = 8,
    minStartY?: number,
  ): number {
    const text = conditionsFreeText?.trim();
    if (!text) return y;

    const maxY = this.quotationPdfMaxContentY(doc, reserveBottom);
    const bump = (yy: number, need = 8): number => {
      if (yy + need <= maxY) return yy;
      doc.addPage();
      return minStartY ?? margin + 8;
    };

    y = bump(y, 10);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(titleFontSize);
    doc.setTextColor(...T.primary);
    doc.text('CONSIDERACIONES COMERCIALES', margin, y);
    y += 5.5;

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(bodyFontSize);
    doc.setTextColor(0, 0, 0);
    for (const para of text.split(/\r?\n/)) {
      const trimmed = para.trim();
      if (!trimmed) {
        y += 2;
        continue;
      }
      for (const line of doc.splitTextToSize(trimmed, tableInnerW)) {
        y = bump(y, 5);
        doc.text(line, margin, y);
        y += 4.1;
      }
      y += 1;
    }
    return y + 4;
  }

  /**
   * Tras la tabla de productos: 1) Condiciones comerciales, 2) Consideraciones comerciales.
   */
  private drawPdfQuotationOperacionYComerciales(
    doc: jsPDF,
    T: PdfQuotationTheme,
    margin: number,
    tableInnerW: number,
    y: number,
    typeLabel: string,
    moneyLabel: string,
    penExchangeLine: string | null,
    payName: string,
    conditionsFreeText: string | null,
  ): number {
    const reserveBottom = 22;
    const maxY = this.quotationPdfMaxContentY(doc, reserveBottom);
    const bump = (yy: number, need = 10): number => {
      if (yy + need <= maxY) return yy;
      doc.addPage();
      return margin + 8;
    };

    y = bump(y);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(9);
    doc.setTextColor(...T.primary);
    doc.text('CONDICIONES COMERCIALES', margin, y);
    y += 5.5;

    const L = (yy: number, label: string, value: string): number =>
      this.pdfPdfBoldLabelParagraphAtPageSafe(
        doc,
        T,
        margin,
        reserveBottom,
        margin,
        tableInnerW,
        yy,
        label,
        value,
      );

    y = L(y, 'Tipo:', typeLabel);
    y = L(y, 'Moneda:', moneyLabel);
    if (penExchangeLine != null) {
      y = L(y, 'Tipo de cambio (PEN/USD):', penExchangeLine);
    }
    y = L(y, 'Método de pago:', payName);
    y += 4;

    y = this.drawPdfQuotationConsideracionesComerciales(
      doc,
      T,
      margin,
      tableInnerW,
      y,
      conditionsFreeText,
      reserveBottom,
    );
    return y;
  }

  private cropImageDataUrlToSquare(dataUrl: string): Promise<string | null> {
    return new Promise((resolve) => {
      if (typeof document === 'undefined') {
        resolve(null);
        return;
      }
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        if (!w || !h) {
          resolve(null);
          return;
        }
        const side = Math.min(w, h);
        const sx = Math.floor((w - side) / 2);
        const sy = Math.floor((h - side) / 2);
        const canvas = document.createElement('canvas');
        canvas.width = side;
        canvas.height = side;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(null);
          return;
        }
        ctx.drawImage(img, sx, sy, side, side, 0, 0, side, side);
        try {
          const mime = dataUrl.includes('image/jpeg') ? 'image/jpeg' : 'image/png';
          resolve(canvas.toDataURL(mime, 0.92));
        } catch {
          resolve(canvas.toDataURL('image/png'));
        }
      };
      img.onerror = () => resolve(null);
      img.src = dataUrl;
    });
  }

  /** Genera el PDF Compresores y lo devuelve como Blob (opcionalmente fusiona condiciones). */
  private async saveCompresoresQuotationPdf(doc: jsPDF): Promise<Blob> {
    const mainBytes = doc.output('arraybuffer') as ArrayBuffer;
    try {
      const merged = await this.mergePdfWithCompresoresConditionsAppend(mainBytes);
      return new Blob([Uint8Array.from(merged)], { type: 'application/pdf' });
    } catch {
      return new Blob([mainBytes], { type: 'application/pdf' });
    }
  }

  private downloadPdfBlob(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    URL.revokeObjectURL(url);
  }

  /** Anexa todas las páginas de `condiciones-comerciales-2026.pdf` al PDF de la cotización. */
  private async mergePdfWithCompresoresConditionsAppend(mainPdf: ArrayBuffer): Promise<Uint8Array> {
    const mainDoc = await PDFDocument.load(mainPdf);
    const appendBytes = await firstValueFrom(
      this.http.get(COMPRESORES_APPEND_CONDITIONS_PDF_URL, { responseType: 'arraybuffer' }),
    );
    const appendDoc = await PDFDocument.load(appendBytes);
    const copied = await mainDoc.copyPages(appendDoc, appendDoc.getPageIndices());
    for (const page of copied) mainDoc.addPage(page);
    return mainDoc.save();
  }

  private async generateQuotationPdfCompresores(
    row: QuotationRow,
    T: PdfQuotationTheme,
    logoDataUrl: string | null = null,
    productImages: Map<number, string | null> = new Map(),
    heroImageDataUrl: string | null = null,
    bankAccounts: string = '',
    creatorUser: AdminUser | null = null,
    creatorIconPng: string | null = null,
    companyRazonSocial: string = '',
    companyRuc: string = '',
  ): Promise<Blob> {
    const doc = new jsPDF();
    const margin = 16;
    const pageW = doc.internal.pageSize.getWidth();
    const pageH = doc.internal.pageSize.getHeight();
    const tableInnerW = pageW - 2 * margin;
    const headerBottomY = this.estimatePdfQuotationLetterheadBottomY(doc, margin, pageW, logoDataUrl);

    const reserveBottom = 18;
    const ensureSpace = (needMm: number, y: number): number => {
      if (y + needMm <= pageH - reserveBottom) return y;
      doc.addPage();
      return headerBottomY;
    };

    const lines = this.linesForQuotationId(row.id);
    const client = this.clientForPdf(row);
    const pay = this.paymentMethods().find((p) => p.id === row.payment_methods);
    const typeLabel = this.typeOpts.find((o) => o.value === row.quotation_type)?.label ?? row.quotation_type;
    const isServicePdf = this.isServiceQuotationPdf(row);
    let penEx: string | null = null;
    if (row.money === 'PEN') {
      const ex = this.exchangeRateFromRow(row);
      penEx = ex != null ? String(ex) : '—';
    }

    const drawCompresoresSeparators = (yy: number): number => {
      const x1 = margin;
      const x2 = pageW - margin;

      // Línea sutil de ancho completo
      doc.setDrawColor(...T.border);
      doc.setLineWidth(0.25);
      doc.line(x1, yy + 1.2, x2, yy + 1.2);

      // Acento minimalista centrado (barra corta, color principal)
      const cx = (x1 + x2) / 2;
      const accentW = Math.min(44, x2 - x1 - 20);
      doc.setDrawColor(...T.primary);
      doc.setLineWidth(0.9);
      doc.line(cx - accentW / 2, yy + 1.2, cx + accentW / 2, yy + 1.2);

      return yy + 8;
    };

    const drawCompresoresSectionTitle = (title: string, yy: number): number => {
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(11);
      doc.setTextColor(...T.primary);
      doc.text(title, margin, yy);
      return yy + 7.5;
    };

    const drawCompresoresPageHeaderContent = (title: string, yyStart: number): number => {
      let yy = yyStart;
      yy = this.drawPdfQuotationClienteComercializador(
        doc,
        T,
        margin,
        tableInnerW,
        yy,
        client,
        companyRazonSocial,
        companyRuc,
        this.quotationClientContactDisplayName(row),
      );
      yy = drawCompresoresSeparators(yy - 2);
      yy = drawCompresoresSectionTitle(title, yy);
      return yy;
    };

    /**
     * Abre una sección aprovechando el espacio libre de la página actual.
     * Solo salta de página (repitiendo cliente/comercializador) si no cabe `needMm`.
     */
    const startCompresoresSection = (title: string, needMm: number, yy: number): number => {
      if (yy + needMm <= pageH - reserveBottom) {
        return drawCompresoresSectionTitle(title, drawCompresoresSeparators(yy - 2));
      }
      doc.addPage();
      return drawCompresoresPageHeaderContent(title, headerBottomY);
    };

    // ===== Página 1: Precios =====
    let y = headerBottomY;

    // Datos de cliente/comercializador justo debajo del header
    y = this.drawPdfQuotationClienteComercializador(
      doc,
      T,
      margin,
      tableInnerW,
      y,
      client,
      companyRazonSocial,
      companyRuc,
      this.quotationClientContactDisplayName(row),
    );
    y = drawCompresoresSeparators(y - 2);

    if (isServicePdf) {
      y = drawCompresoresSectionTitle('RESUMEN DE PRECIOS', y);
    }

    // Imagen grande (primer producto) antes del cuadro de precios — omitida en servicios
    const firstLineWithImg = lines.find((l) => !!productImages.get(l.product));
    const heroLine = firstLineWithImg ?? lines[0];
    const heroImg =
      isServicePdf
        ? null
        : heroImageDataUrl ?? (heroLine ? productImages.get(heroLine.product) ?? null : null);
    if (heroImg) {
      try {
        const fmt: 'PNG' | 'JPEG' = heroImg.includes('image/jpeg') ? 'JPEG' : 'PNG';
        // Evita que imágenes panorámicas "dominen" el ancho y parezcan estiradas:
        // se limita el ancho máximo del bloque hero.image.png
        const heroMaxW = Math.min(tableInnerW, 112);
        const { w, h } = this.pdfHeroImageDisplayMm(doc, heroImg, heroMaxW, 66);
        y = ensureSpace(h + 8, y);
        const cx = margin + (tableInnerW - w) / 2;
        doc.addImage(heroImg, fmt, cx, y, w, h);
        y += h + 6;
      } catch {
        /* imagen opcional */
      }
    }

    const showSku = row.see_sku;
    const money = row.money;
    const col = showSku
      ? { num: 9, sku: 26, desc: 72, cant: 12, pUnit: 30, pTot: 33 }
      : { num: 9, desc: 98, cant: 12, pUnit: 31, pTot: 32 };
    const descIdx = showSku ? 2 : 1;
    const colSum = 182;
    const descColWidthMm = (tableInnerW * col.desc) / colSum;
    const head = showSku
      ? [['#', 'Nro. Parte', 'Descripción', 'Cant.', 'Valor Unit.', 'Valor Total']]
      : [['#', 'Descripción', 'Cant.', 'Valor Unit.', 'Valor Total']];

    const lineBody: RowInput[] = lines.map((line, idx) => {
      const pu = Number(line.product_price);
      const subt = line.cant * pu;
      const item = String(idx + 1);
      const puStr = this.formatMoneyPdfPlain(pu);
      const subStr = this.formatMoneyPdfPlain(subt);
      const sym = money === 'PEN' ? 'S/' : '$';
      if (showSku) {
        return [item, this.productLineLabel(line), ' ', String(line.cant), `${sym} ${puStr}`, `${sym} ${subStr}`];
      }
      return [item, ' ', String(line.cant), `${sym} ${puStr}`, `${sym} ${subStr}`];
    });

    const nProductRows = lineBody.length;

    const subtotal = this.subtotalForQuotationId(row.id);
    const disc = Number(row.discount);
    const baseImponible = Math.max(0, subtotal - disc);
    const igv = baseImponible * 0.18;
    const totalConIgv = baseImponible + igv;

    const labelSpan = showSku ? 5 : 4;
    const summaryRows: RowInput[] = [];
    if (disc > 0) {
      summaryRows.push(
        [
          { content: 'Valor subTotal', colSpan: labelSpan, styles: { halign: 'right', fontStyle: 'bold' } },
          { content: this.formatMoneyPdf(money, subtotal), styles: { halign: 'right', fontStyle: 'bold' } },
        ],
        [
          { content: 'Descuento', colSpan: labelSpan, styles: { halign: 'right', fontStyle: 'bold' } },
          { content: `- ${this.formatMoneyPdf(money, disc)}`, styles: { halign: 'right', fontStyle: 'bold' } },
        ],
      );
    }
    summaryRows.push(
      [
        {
          content: disc > 0 ? 'Valor subTotal (con descuento)' : 'Valor subTotal',
          colSpan: labelSpan,
          styles: { halign: 'right', fontStyle: 'bold' },
        },
        { content: this.formatMoneyPdf(money, baseImponible), styles: { halign: 'right', fontStyle: 'bold' } },
      ],
      [
        { content: 'IGV 18%', colSpan: labelSpan, styles: { halign: 'right', fontStyle: 'bold' } },
        { content: this.formatMoneyPdf(money, igv), styles: { halign: 'right', fontStyle: 'bold' } },
      ],
      [
        {
          content: 'Precio total',
          colSpan: labelSpan,
          styles: { halign: 'right', fontStyle: 'bold', fillColor: T.totalBar, textColor: T.white },
        },
        {
          content: this.formatMoneyPdf(money, totalConIgv),
          styles: { halign: 'right', fontStyle: 'bold', fillColor: T.totalBar, textColor: T.white },
        },
      ],
    );

    autoTable(doc, {
      startY: y,
      head,
      body: [...lineBody, ...summaryRows],
      theme: 'plain',
      styles: {
        fontSize: 8.5,
        cellPadding: { top: 3, bottom: 3, left: 2, right: 2 },
        valign: 'middle',
        lineColor: T.border,
        lineWidth: 0.15,
        textColor: [...T.totalBar],
      },
      headStyles: {
        fillColor: T.primary,
        textColor: T.white,
        fontStyle: 'bold',
        fontSize: 8.5,
        halign: 'center',
        valign: 'middle',
        lineWidth: 0,
        cellPadding: { top: 4, bottom: 4, left: 2, right: 2 },
      },
      columnStyles: showSku
        ? {
            0: { cellWidth: col.num, halign: 'center' },
            1: { cellWidth: col.sku, halign: 'left' },
            2: { cellWidth: col.desc, halign: 'left' },
            3: { cellWidth: col.cant, halign: 'center' },
            4: { cellWidth: col.pUnit, halign: 'right' },
            5: { cellWidth: col.pTot, halign: 'right' },
          }
        : {
            0: { cellWidth: col.num, halign: 'center' },
            1: { cellWidth: col.desc, halign: 'left' },
            2: { cellWidth: col.cant, halign: 'center' },
            3: { cellWidth: col.pUnit, halign: 'right' },
            4: { cellWidth: col.pTot, halign: 'right' },
          },
      margin: { left: margin, right: margin, top: headerBottomY },
      tableWidth: tableInnerW,
      didParseCell: (data) => {
        if (data.section !== 'body' || data.column.index == null) return;
        const lineIdx = this.resolveQuotationPdfProductLineIndex(data.row, nProductRows);
        if (lineIdx == null) return;
        if (data.column.index === descIdx) {
          const qLine = lines[lineIdx];
          if (qLine) {
            data.cell.styles.minCellHeight = this.estimatePdfPriceDescWithDeliveryHeight(
              doc,
              qLine,
              row,
              descColWidthMm,
            );
            data.cell.styles.valign = 'top';
          }
        }
      },
      willDrawCell: (data) => {
        if (data.section !== 'body' || data.column.index !== descIdx) return;
        const lineIdx = this.resolveQuotationPdfProductLineIndex(data.row, nProductRows);
        if (lineIdx != null) {
          data.cell.text = [];
        }
      },
      didDrawCell: (data) => {
        if (data.section !== 'body' || data.column.index !== descIdx) return;
        const lineIdx = this.resolveQuotationPdfProductLineIndex(data.row, nProductRows);
        if (lineIdx == null) return;
        const qLine = lines[lineIdx];
        if (!qLine) return;
        const cell = data.cell;
        const padL = cell.padding('left');
        const padT = cell.padding('top');
        const padR = cell.padding('right');
        const left = cell.x + padL;
        const textW = Math.max(18, cell.width - padL - padR);
        const maxY = cell.y + cell.height - cell.padding('bottom');
        const main = this.displayLineDescription(qLine, row);
        const dtLabel = this.lineDeliveryTimeLabelUnderItemPdf(qLine, row);
        this.drawPdfItemDescriptionWithDeliveryTime(
          doc,
          left,
          textW,
          cell.y + padT + 3.3,
          maxY,
          main,
          dtLabel,
          T,
          true,
        );
        doc.setFont('helvetica', 'normal');
        doc.setTextColor(...T.totalBar);
      },
    });

    const lastY = (doc as jsPDF & { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY;
    y = (lastY ?? y + 24) + 8;

    if (isServicePdf) {
      y = this.drawPdfQuotationWorksSection(
        doc,
        T,
        margin,
        tableInnerW,
        y,
        row.works,
        'TRABAJOS A REALIZAR',
        headerBottomY,
      );
    } else {
      y = this.drawPdfQuotationWorksSection(doc, T, margin, tableInnerW, y, row.works, 'SERVICIO TÉCNICO', headerBottomY);
    }

    // ===== Página 2+: Datos técnicos (solo productos con ficha técnica; no en servicios) =====
    const linesWithDatasheet = isServicePdf
      ? []
      : lines.filter((l) => this.hasLineDatasheetForPdf(l));
    if (linesWithDatasheet.length > 0) {
    y = startCompresoresSection('DATOS TÉCNICOS', COMPRESORES_SECTION_MIN_TECH_MM, y);

    const colGap = 6;
    const colW = (tableInnerW - colGap) / 2;
    const leftX = margin;
    const rightX = margin + colW + colGap;

    const drawTechRow = (line: QuotationProductRow) => {
      // Página "Datos técnicos": solo la descripción del producto, sin prefijo de alquiler.
      const title = this.productLineDescription(line);
      const ds = this.lineDatasheetForPdf(line);
      const gw = this.lineWarrantyForPdf(line);
      const img = productImages.get(line.product);

      const rightText: string[] = [];
      rightText.push(title);
      if (ds?.trim()) rightText.push(ds.trim());
      if (gw?.trim()) rightText.push(`GARANTÍA: ${gw.trim()}`);

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8.5);
      const rightLines = rightText.flatMap((t, idx) => {
        const wrap = doc.splitTextToSize(t, colW);
        if (idx === 0) return wrap;
        return [''].concat(wrap);
      });
      const estRightH = Math.max(1, rightLines.length) * 4.2 + 6;

      let imgH = 34;
      let imgW = colW;
      if (img) {
        try {
          const maxW = colW;
          const maxH = 56;
          const size = this.pdfImageDisplayMmFromDataUrl(doc, img, maxW, maxH);
          imgW = size.w;
          imgH = size.h;
        } catch {
          imgW = colW;
          imgH = 34;
        }
      }

      const rowH = Math.max(estRightH, imgH + 8) + 8;
      if (y + rowH > pageH - reserveBottom) {
        doc.addPage();
        y = drawCompresoresPageHeaderContent('DATOS TÉCNICOS', headerBottomY);
      }

      // Imagen izquierda
      if (img) {
        try {
          const fmt: 'PNG' | 'JPEG' = img.includes('image/jpeg') ? 'JPEG' : 'PNG';
          const ix = leftX + (colW - imgW) / 2;
          doc.addImage(img, fmt, ix, y, imgW, imgH);
        } catch {
          /* imagen opcional */
        }
      }

      // Texto derecha (ficha)
      let ty = y;
      doc.setTextColor(0, 0, 0);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(9.5);
      const titleLines = doc.splitTextToSize(title, colW);
      for (const tl of titleLines) {
        doc.text(tl, rightX, ty);
        ty += 4.6;
      }
      ty += 1.5;

      if (ds?.trim()) {
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(8.5);
        doc.setTextColor(...T.textBody);
        for (const dl of doc.splitTextToSize(ds.trim(), colW)) {
          doc.text(dl, rightX, ty);
          ty += 4.1;
        }
        ty += 2;
      }

      if (gw?.trim()) {
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(8.5);
        doc.setTextColor(...T.textBody);
        doc.text(`GARANTÍA: ${gw.trim()}`.toUpperCase(), rightX, ty);
        ty += 5;
      }

      y += rowH;
    };

    for (const line of linesWithDatasheet) drawTechRow(line);
    }

    const ensureCondicionesY = (needMm: number, yy: number): number => {
      if (yy + needMm <= pageH - reserveBottom) return yy;
      doc.addPage();
      return drawCompresoresPageHeaderContent('CONDICIONES COMERCIALES', headerBottomY);
    };

    // ===== Condiciones comerciales (aprovecha la página actual; si no cabe, repite cabecera) =====
    y = startCompresoresSection('CONDICIONES COMERCIALES', COMPRESORES_SECTION_MIN_CONDICIONES_MM, y);

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    doc.setTextColor(...T.textBody);

    const baseLines: string[] = [];
    baseLines.push(`Tipo: ${typeLabel}`);
    baseLines.push(`Moneda: ${row.money}`);
    if (penEx != null) baseLines.push(`Tipo de cambio (PEN/USD): ${penEx}`);
    baseLines.push(`Forma de pago: ${(pay?.name ?? '—').trim()}`);

    for (const bl of baseLines) {
      y = ensureCondicionesY(5, y);
      doc.text(bl, margin, y);
      y += 4.6;
    }
    y += 6;

    y = this.drawPdfQuotationConsideracionesComerciales(
      doc,
      T,
      margin,
      tableInnerW,
      y,
      row.conditions,
      reserveBottom,
      10,
      9,
      headerBottomY,
    );

    const bankText = bankAccounts?.trim();
    if (bankText) {
      y = ensureCondicionesY(12, y);
      doc.setDrawColor(...T.border);
      doc.setLineWidth(0.2);
      doc.line(margin, y, pageW - margin, y);
      y += 6;

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(9.5);
      doc.setTextColor(...T.primary);
      doc.text('CUENTAS BANCARIAS', margin, y);
      y += 5.5;

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8.5);
      doc.setTextColor(...T.textBody);
      for (const para of bankText.split(/\r?\n/)) {
        const trimmed = para.trim();
        if (!trimmed) {
          y += 2;
          continue;
        }
        for (const line of doc.splitTextToSize(trimmed, tableInnerW)) {
          y = ensureCondicionesY(5, y);
          doc.text(line, margin, y);
          y += 4.1;
        }
        y += 1;
      }
      y += 4;
    }

    // ===== Elaborado por: bloque atómico, se mide antes de dibujar.
    // Si no entra completo se prueba una variante compacta; solo si tampoco cabe pasa a una
    // página nueva, donde va la firma sola (sin repetir el título de la sección).
    {
      const cx = pageW / 2;
      const displayName =
        creatorUser != null
          ? this.sellerDisplay(creatorUser)
          : row.user > 0
            ? this.asesorDisplayFromRow(row)
            : '—';
      const emailStr = creatorUser?.email?.trim() || row.user_detail?.email?.trim() || '—';
      const phoneStr = creatorUser?.cellphone?.trim() || row.user_detail?.cellphone?.trim() || '—';
      const role = creatorUser?.profile?.role;

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(11);
      const nameLines: string[] = doc.splitTextToSize(displayName, tableInnerW - 8);
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8);
      const emailLines: string[] = doc.splitTextToSize(emailStr, tableInnerW - 8);
      const phoneLines: string[] = doc.splitTextToSize(phoneStr, tableInnerW - 8);

      const full = { rule: 8, icon: 11, iconGap: 5, tail: 2 };
      const compact = { rule: 4.5, icon: 7, iconGap: 3, tail: 1 };
      const layoutHeight = (l: typeof full): number =>
        l.rule +
        (creatorIconPng ? l.icon + l.iconGap : 2) +
        5 +
        nameLines.length * 5 +
        1 +
        emailLines.length * 4.2 +
        l.tail +
        phoneLines.length * 4.2 +
        l.tail +
        (role ? 4.5 : 0);
      const fits = (l: typeof full): boolean => y + layoutHeight(l) <= pageH - reserveBottom;

      let lay = full;
      if (!fits(full)) {
        if (fits(compact)) {
          lay = compact;
        } else {
          doc.addPage();
          y = headerBottomY;
        }
      }

      doc.setDrawColor(...T.border);
      doc.setLineWidth(0.2);
      doc.line(margin + 28, y, pageW - margin - 28, y);
      y += lay.rule;

      if (creatorIconPng) {
        try {
          doc.addImage(creatorIconPng, 'PNG', cx - lay.icon / 2, y, lay.icon, lay.icon);
        } catch {
          /* icono opcional */
        }
        y += lay.icon + lay.iconGap;
      } else {
        y += 2;
      }

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(8);
      doc.setTextColor(...T.primary);
      doc.text('Elaborado por', cx, y, { align: 'center' });
      y += 5;

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(11);
      doc.setTextColor(0, 0, 0);
      for (const line of nameLines) {
        doc.text(line, cx, y, { align: 'center' });
        y += 5;
      }
      y += 1;

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8);
      doc.setTextColor(...T.muted);
      for (const line of emailLines) {
        doc.text(line, cx, y, { align: 'center' });
        y += 4.2;
      }
      y += lay.tail;
      for (const line of phoneLines) {
        doc.text(line, cx, y, { align: 'center' });
        y += 4.2;
      }
      y += lay.tail;

      if (role) {
        doc.text(this.roleLabelPdf(role), cx, y, { align: 'center' });
        y += 4.5;
      }
    }

    // Header repetible en todas las páginas (sin duplicarlo dentro del flujo de contenido)
    for (let p = 1; p <= doc.getNumberOfPages(); p++) {
      doc.setPage(p);
      this.drawPdfQuotationLetterhead(doc, T, margin, pageW, logoDataUrl, row.correlativo, row.creation_date);
    }

    doc.setPage(doc.getNumberOfPages());
    doc.setFontSize(7);
    doc.setTextColor(...T.muted);
    doc.text('Documento generado por CleoSystem', margin, pageH - 10, { maxWidth: tableInnerW });

    return this.saveCompresoresQuotationPdf(doc);
  }

  private generateQuotationPdf(
    row: QuotationRow,
    T: PdfQuotationTheme,
    logoDataUrl: string | null = null,
    productImages: Map<number, string | null> = new Map(),
    bankAccounts: string = '',
    creatorUser: AdminUser | null = null,
    creatorIconPng: string | null = null,
    companyRazonSocial: string = '',
    companyRuc: string = '',
  ): Blob {
    const doc = new jsPDF();
    const margin = 16;
    const pageW = doc.internal.pageSize.getWidth();
    const tableInnerW = pageW - 2 * margin;

    let y = this.drawPdfQuotationLetterhead(doc, T, margin, pageW, logoDataUrl, row.correlativo, row.creation_date);

    const client = this.clientForPdf(row);
    const pay = this.paymentMethods().find((p) => p.id === row.payment_methods);
    const typeLabel = this.typeOpts.find((o) => o.value === row.quotation_type)?.label ?? row.quotation_type;
    let penEx: string | null = null;
    if (row.money === 'PEN') {
      const ex = this.exchangeRateFromRow(row);
      penEx = ex != null ? String(ex) : '—';
    }

    y = this.drawPdfQuotationClienteComercializador(
      doc,
      T,
      margin,
      tableInnerW,
      y,
      client,
      companyRazonSocial,
      companyRuc,
      this.quotationClientContactDisplayName(row),
    );

    doc.setDrawColor(...T.border);
    doc.setLineWidth(0.2);
    doc.line(margin, y, pageW - margin, y);
    y += 7;

    const lines = this.linesForQuotationId(row.id);
    const isServicePdf = this.isServiceQuotationPdf(row);
    const showSku = row.see_sku;
    const money = row.money;
    const descIdx = showSku ? 2 : 1;
    const col = showSku
      ? { num: 9, sku: 26, desc: 72, cant: 12, pUnit: 30, pTot: 33 }
      : { num: 9, desc: 98, cant: 12, pUnit: 31, pTot: 32 };
    /** Anchos relativos (9+26+72+… y 9+98+…) suman 182 en ambos modos. */
    const colSum = 182;
    const descColWidthMm = (tableInnerW * col.desc) / colSum;

    if (isServicePdf) {
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(10);
      doc.setTextColor(...T.primary);
      doc.text('RESUMEN DE PRECIOS', margin, y);
      y += 7;
    }

    const head = showSku
      ? [['#', 'Nro. Parte', 'Descripción', 'Cant.', 'P.Unit.', 'P.Total']]
      : [['#', 'Descripción', 'Cant.', 'P.Unit.', 'P.Total']];
    /** Texto de descripción se dibuja en `didDrawCell`; placeholder para no duplicar. */
    const lineBody: string[][] = lines.map((line, idx) => {
      const sku = this.productLineLabel(line);
      const pu = Number(line.product_price);
      const subt = line.cant * pu;
      const item = String(idx + 1);
      const puStr = this.formatMoneyPdfPlain(pu);
      const subStr = this.formatMoneyPdfPlain(subt);
      if (showSku) {
        return [item, sku, ' ', String(line.cant), puStr, subStr];
      }
      return [item, ' ', String(line.cant), puStr, subStr];
    });

    const subtotal = this.subtotalForQuotationId(row.id);
    const disc = Number(row.discount);
    const baseImponible = Math.max(0, subtotal - disc);
    const igv = baseImponible * 0.18;
    const totalConIgv = baseImponible + igv;

    const labelSpan = showSku ? 5 : 4;
    const sumFont = 9;
    const sumPad = { top: 3.5, bottom: 3, left: 2, right: 2 };
    const sumTopPad = { ...sumPad, top: 6 };
    const sumRowStyle = {
      halign: 'right' as const,
      fontSize: sumFont,
      cellPadding: sumTopPad,
      fillColor: T.primaryLight,
      textColor: T.totalBar,
      fontStyle: 'bold' as const,
    };
    const sumRowStylePad = {
      halign: 'right' as const,
      fontSize: sumFont,
      cellPadding: sumPad,
      fillColor: T.primaryLight,
      textColor: T.totalBar,
      fontStyle: 'bold' as const,
    };

    /** Misma tabla: líneas + totales con colSpan (sin segunda tabla suelta). */
    const summaryRows: RowInput[] = [];
    if (disc > 0) {
      summaryRows.push(
        [
          {
            content: 'Subtotal',
            colSpan: labelSpan,
            styles: { ...sumRowStyle },
          },
          {
            content: this.formatMoneyPdf(money, subtotal),
            styles: { ...sumRowStyle },
          },
        ],
        [
          {
            content: 'Descuento',
            colSpan: labelSpan,
            styles: { ...sumRowStylePad },
          },
          {
            content: `- ${this.formatMoneyPdf(money, disc)}`,
            styles: { ...sumRowStylePad },
          },
        ],
      );
    }
    summaryRows.push(
      [
        {
          content: 'Valor Venta',
          colSpan: labelSpan,
          styles: {
            halign: 'right',
            fontSize: sumFont,
            cellPadding: disc > 0 ? sumPad : sumTopPad,
            fillColor: T.primaryLight,
            textColor: T.totalBar,
            fontStyle: 'bold',
          },
        },
        {
          content: this.formatMoneyPdf(money, baseImponible),
          styles: {
            halign: 'right',
            fontSize: sumFont,
            cellPadding: disc > 0 ? sumPad : sumTopPad,
            fillColor: T.primaryLight,
            textColor: T.totalBar,
            fontStyle: 'bold',
          },
        },
      ],
      [
        {
          content: 'I.G.V. (18%)',
          colSpan: labelSpan,
          styles: {
            halign: 'right',
            fontSize: sumFont,
            cellPadding: sumPad,
            fillColor: T.primaryLight,
            textColor: T.totalBar,
            fontStyle: 'bold',
          },
        },
        {
          content: this.formatMoneyPdf(money, igv),
          styles: {
            halign: 'right',
            fontSize: sumFont,
            cellPadding: sumPad,
            fillColor: T.primaryLight,
            textColor: T.totalBar,
            fontStyle: 'bold',
          },
        },
      ],
      [
        {
          content: 'Venta Total',
          colSpan: labelSpan,
          styles: {
            halign: 'right',
            fontSize: 10,
            fontStyle: 'bold',
            fillColor: T.totalBar,
            textColor: T.white,
            cellPadding: { ...sumPad, top: 4, bottom: 4 },
          },
        },
        {
          content: this.formatMoneyPdf(money, totalConIgv),
          styles: {
            halign: 'right',
            fontSize: 10,
            fontStyle: 'bold',
            fillColor: T.totalBar,
            textColor: T.white,
            cellPadding: { ...sumPad, top: 4, bottom: 4 },
          },
        },
      ],
    );

    const body: RowInput[] = [...lineBody, ...summaryRows];

    const nProductRows = lineBody.length;

    autoTable(doc, {
      startY: y,
      head,
      body,
      theme: 'plain',
      styles: {
        fontSize: 8.5,
        cellPadding: { top: 3.5, bottom: 3.5, left: 2, right: 2 },
        valign: 'middle',
        lineColor: T.border,
        lineWidth: 0.15,
        textColor: [...T.totalBar],
      },
      headStyles: {
        fillColor: T.primary,
        textColor: T.white,
        fontStyle: 'bold',
        fontSize: 8.5,
        halign: 'center',
        valign: 'middle',
        lineWidth: 0,
        cellPadding: { top: 4, bottom: 4, left: 2, right: 2 },
      },
      columnStyles: showSku
        ? {
            0: { cellWidth: col.num },
            1: { cellWidth: col.sku },
            2: { cellWidth: col.desc },
            3: { cellWidth: col.cant },
            4: { cellWidth: col.pUnit },
            5: { cellWidth: col.pTot },
          }
        : {
            0: { cellWidth: col.num },
            1: { cellWidth: col.desc },
            2: { cellWidth: col.cant },
            3: { cellWidth: col.pUnit },
            4: { cellWidth: col.pTot },
          },
      margin: { left: margin, right: margin },
      tableWidth: tableInnerW,
      /** Fila completa a la página siguiente si no cabe; evita partir celdas con descripción/ficha dibujada a mano. */
      rowPageBreak: 'avoid',
      didParseCell: (data) => {
        if (data.section === 'head') {
          data.cell.styles.halign = 'center';
          return;
        }
        if (data.section !== 'body' || data.column.index == null) return;
        const lineIdx = this.resolveQuotationPdfProductLineIndex(data.row, nProductRows);
        if (lineIdx != null) {
          if (data.column.index === descIdx) {
            const qLine = lines[lineIdx];
            if (qLine) {
              data.cell.styles.minCellHeight = this.estimatePdfDescCellHeight(
                doc,
                qLine,
                descColWidthMm,
                productImages,
                T,
                row,
              );
              data.cell.styles.valign = 'top';
            }
          }
          if (lineIdx % 2 === 1) {
            data.cell.styles.fillColor = T.stripe;
          }
          const i = data.column.index;
          if (showSku) {
            if (i >= 4) data.cell.styles.halign = 'right';
            else if (i === 0 || i === 3) data.cell.styles.halign = 'center';
            else data.cell.styles.halign = 'left';
          } else {
            if (i >= 3) data.cell.styles.halign = 'right';
            else if (i === 0 || i === 2) data.cell.styles.halign = 'center';
            else data.cell.styles.halign = 'left';
          }
        }
      },
      willDrawCell: (data) => {
        if (data.section !== 'body' || data.column.index !== descIdx) return;
        const lineIdx = this.resolveQuotationPdfProductLineIndex(data.row, nProductRows);
        if (lineIdx != null) {
          data.cell.text = [];
        }
      },
      didDrawCell: (data) => {
        if (data.section !== 'body' || data.column.index !== descIdx) return;
        const lineIdx = this.resolveQuotationPdfProductLineIndex(data.row, nProductRows);
        if (lineIdx == null) return;
        const qLine = lines[lineIdx];
        if (!qLine) return;
        const cell = data.cell;
        const padL = cell.padding('left');
        const padT = cell.padding('top');
        const padR = cell.padding('right');
        const imgData = isServicePdf ? null : productImages.get(qLine.product);
        const hasImg = !!imgData;
        const left = cell.x + padL;
        const textW = Math.max(18, cell.width - padL - padR);
        /** No dibujar más allá del borde inferior de la celda (respaldo si la tabla partiera una fila). */
        const maxY = cell.y + cell.height - cell.padding('bottom');
        let cy = cell.y + padT + 3.3;
        const main = this.displayLineDescription(qLine, row);
        const dtLabel = this.lineDeliveryTimeLabelUnderItemPdf(qLine, row);
        cy = this.drawPdfItemDescriptionWithDeliveryTime(
          doc,
          left,
          textW,
          cy,
          maxY,
          main,
          dtLabel,
          T,
        );
        doc.setFont('helvetica', 'normal');
        doc.setTextColor(...T.totalBar);
        if (!isServicePdf) {
          const ds = this.lineDatasheetForPdf(qLine);
          if (this.hasLineDatasheetForPdf(qLine)) {
            cy += 1.2;
            if (cy <= maxY) {
              doc.setFont('times', 'bold');
              doc.setFontSize(8.5);
              doc.setTextColor(...T.textLabel);
              doc.text('Ficha técnica', left, cy);
              cy += 4;
              doc.setFont('times', 'italic');
              doc.setFontSize(8);
              doc.setTextColor(...T.textCaption);
              for (const dl of doc.splitTextToSize(ds, textW)) {
                if (cy > maxY) break;
                doc.text(dl, left, cy);
                cy += 3.5;
              }
            }
          }
        }
        const gw = !isServicePdf ? this.lineWarrantyForPdf(qLine) : '';
        if (gw) {
          const garantiaText = `GARANTIA: ${gw}`.toUpperCase();
          cy +=
            !isServicePdf && this.hasLineDatasheetForPdf(qLine) ? 2 : 1.2;
          if (cy <= maxY) {
            doc.setFont('helvetica', 'bold');
            doc.setFontSize(7);
            doc.setTextColor(...T.textLabel);
            for (const gl of doc.splitTextToSize(garantiaText, textW)) {
              if (cy > maxY) break;
              doc.text(gl, left, cy);
              cy += 3.5;
            }
          }
        }
        doc.setFont('helvetica', 'normal');
        doc.setTextColor(...T.totalBar);
        if (!isServicePdf && hasImg && imgData) {
          try {
            cy += 3;
            const fmt: 'PNG' | 'JPEG' = imgData.includes('image/jpeg') ? 'JPEG' : 'PNG';
            let { w: dw, h: dh } = this.pdfDescImageDisplayMm(doc, imgData, textW);
            const captionReserve = 5.2;
            const room = maxY - cy;
            if (room < 4 + captionReserve) {
              /* sin espacio para imagen + leyenda */
            } else {
              const maxImgH = room - captionReserve;
              if (dh > maxImgH) {
                const scale = maxImgH / dh;
                dw *= scale;
                dh = maxImgH;
              }
              doc.addImage(imgData, fmt, left, cy, dw, dh);
              cy += dh + 1.8;
              if (cy <= maxY) {
                doc.setFont('helvetica', 'italic');
                doc.setFontSize(6.5);
                doc.setTextColor(...T.textCaption);
                const cap = '*Imagen referencial*';
                const cx = left + dw / 2;
                for (const cl of doc.splitTextToSize(cap, Math.max(16, dw))) {
                  if (cy > maxY) break;
                  doc.text(cl, cx, cy, { align: 'center' });
                  cy += 3.2;
                }
              }
              doc.setFont('helvetica', 'normal');
              doc.setTextColor(...T.totalBar);
            }
          } catch {
            /* imagen opcional */
          }
        }
      },
    });

    const lastY = (doc as jsPDF & { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY;
    y = (lastY ?? y + 24) + 10;

    /** autotable puede dejar grosor/color de trazo o relleno que arruinan líneas/texto siguientes. */
    doc.setLineWidth(0.2);
    doc.setDrawColor(...T.border);
    doc.setFillColor(255, 255, 255);
    doc.line(margin, y - 3, pageW - margin, y - 3);
    y += 4;

    y = this.drawPdfQuotationOperacionYComerciales(
      doc,
      T,
      margin,
      tableInnerW,
      y,
      typeLabel,
      row.money,
      penEx,
      pay?.name ?? '—',
      row.conditions?.trim() ?? null,
    );

    if (isServicePdf) {
      y = this.drawPdfQuotationWorksSection(
        doc,
        T,
        margin,
        tableInnerW,
        y,
        row.works,
        'TRABAJOS A REALIZAR',
      );
    } else {
      y = this.drawPdfQuotationWorksSection(doc, T, margin, tableInnerW, y, row.works);
    }

    y = this.drawPdfBankAccountsSection(doc, pageW, margin, tableInnerW, y, bankAccounts, T);
    y = this.drawPdfQuotationCreatorFooter(
      doc,
      pageW,
      margin,
      y,
      row,
      creatorUser,
      creatorIconPng,
      T,
    );

    const pageH = doc.internal.pageSize.getHeight();
    doc.setFontSize(7);
    doc.setTextColor(...T.muted);
    doc.text(
      'Documento generado por CleoSystem',
      margin,
      pageH - 10,
      { maxWidth: tableInnerW },
    );

    return doc.output('blob') as Blob;
  }

  /** Importe con símbolo según moneda (resúmenes y textos del PDF). */
  private formatMoneyPdf(money: 'PEN' | 'USD', n: number): string {
    const num = n.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return money === 'PEN' ? `S/ ${num}` : `US$ ${num}`;
  }

  /** Cifras en celdas de la tabla de líneas (sin símbolo en cada celda; el resumen lleva moneda). */
  private formatMoneyPdfPlain(n: number): string {
    return n.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  /** Bloque de trabajos / servicio técnico; omitido si el texto es null o vacío. */
  private drawPdfQuotationWorksSection(
    doc: jsPDF,
    T: PdfQuotationTheme,
    margin: number,
    tableInnerW: number,
    y: number,
    works: string | null | undefined,
    sectionTitle = 'SERVICIO TÉCNICO',
    /** Y mínima en páginas nuevas (p. ej. bajo membrete repetido en Compresores). */
    contentTopY?: number,
  ): number {
    const text = works?.trim();
    if (!text) return y;

    const worksReserve = 22;
    const worksMaxY = this.quotationPdfMaxContentY(doc, worksReserve);
    const pageStartY = contentTopY ?? margin + 8;
    const bumpPage = (yy: number, need: number): number => {
      if (yy + need <= worksMaxY) return yy;
      doc.addPage();
      return pageStartY;
    };

    y = bumpPage(y, 12);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.5);
    doc.setTextColor(...T.primary);
    doc.text(sectionTitle, margin, y);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(...T.textBody);
    y += 4.5;
    for (const line of doc.splitTextToSize(text, tableInnerW)) {
      y = bumpPage(y, 4.2);
      doc.text(line, margin, y);
      y += 4.2;
    }
    return y + 5;
  }

  /** Fecha legible para el PDF (sin etiqueta «Creado»). */
  private formatQuotationDatePdf(iso: string): string {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString('es-PE', {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  formatDate(iso: string | undefined): string {
    if (!iso) return '—';
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? iso : d.toLocaleString('es');
  }

  formatMoney(n: number): string {
    return n.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  /** Muestra el % sin forzar siempre dos decimales. */
  formatPercent(v: number | null | undefined): string {
    const n = Number(v ?? 0);
    if (!Number.isFinite(n)) return '0';
    return n.toLocaleString('es-PE', { maximumFractionDigits: 2, minimumFractionDigits: 0 });
  }

  /** Texto de ayuda bajo el selector de vendedor (admin). */
  sellerEligibilityHint(): string {
    if (!this.auth.isAdmin()) return '';
    if (this.sellerContactsLoading()) return 'Cargando contactos del cliente…';
    if (this.sellerHasContacts() && this.sellerEligibleIdsFromContacts().size === 0) {
      return 'Este cliente tiene contactos pero ninguno tiene vendedor asignado. Asigne un vendedor en Contactos del cliente.';
    }
    if (!this.sellerHasContacts()) {
      return 'Cliente sin contactos: puede elegir cualquier usuario con rol Ventas. La regla definitiva debe validarla el servidor.';
    }
    return 'Solo aparecen vendedores asignados a algún contacto de este cliente.';
  }

  private fmt(err: unknown): string {
    if (err instanceof HttpErrorResponse) {
      const d = err.error;
      if (typeof d === 'string') return d;
      if (d && typeof d === 'object') {
        if ('detail' in d && typeof d.detail === 'string') return d.detail;
        const label: Record<string, string> = {
          user: 'Usuario (vendedor)',
          exchange_rate: 'Tipo de cambio',
          client: 'Cliente',
          money: 'Moneda',
          conditions: 'Condiciones',
          works: 'SERVICIO TÉCNICO',
          payment_methods: 'Método de pago',
          quotation_type: 'Tipo de cotización',
          rental_unit: 'Modalidad de alquiler',
          rental_quantity: 'Cantidad de alquiler',
          discount: 'Descuento',
          final_price: 'Total',
        };
        const parts: string[] = [];
        for (const [key, val] of Object.entries(d)) {
          if (key === 'detail') continue;
          const name = label[key] ?? key;
          if (Array.isArray(val)) {
            for (const msg of val) {
              if (typeof msg === 'string') parts.push(`${name}: ${msg}`);
            }
          } else if (typeof val === 'string') {
            parts.push(`${name}: ${val}`);
          }
        }
        if (parts.length) return parts.join(' · ');
        const first = Object.values(d)[0];
        if (Array.isArray(first) && typeof first[0] === 'string') return first[0];
        if (typeof first === 'string') return first;
      }
      return err.message || 'Error';
    }
    return 'Error desconocido';
  }
}
