// Proveedor de fulfillment Zipnova (API v2) para Medusa v2: Argentina (AR), Chile (CL) y México (MX).
// Soporta cotización dinámica en checkout, creación de envíos con deduplicación, cancelación,
// etiquetas por URL verificada (cero base64 persistido) y operación con Flota Propia o multicourier.
import { inspect } from "node:util"
import { AbstractFulfillmentProviderService, MedusaError } from "@medusajs/framework/utils"
import type {
  CalculatedShippingOptionPrice,
  CalculateShippingOptionPriceDTO,
  CreateFulfillmentResult,
  CreateShippingOptionDTO,
  FulfillmentDTO,
  FulfillmentItemDTO,
  FulfillmentOption,
  FulfillmentOrderDTO,
  Logger,
  ValidateFulfillmentDataContext,
} from "@medusajs/framework/types"
import { ZipnovaClient, type ZipnovaQuoteOption } from "../../lib/cliente"
import { PAISES_ZIPNOVA, normalizarPaisZipnova, type PaisZipnova } from "../../lib/pais"
import {
  DIMENSIONES_DEFECTO,
  calcularValorDeclarado,
  detalleMontoCotizacion,
  dividirCalleYNumero,
  mapearItemsMedusaAZipnova,
  seleccionarMejorCotizacion,
  type DimensionesDefecto,
} from "../../lib/paquetes"

type InjectedDependencies = {
  logger: Logger
}

export type ZipnovaFulfillmentOptions = {
  /** País de la cuenta Zipnova: AR, CL o MX. */
  country: PaisZipnova
  /** ID numérico de la cuenta en Zipnova. */
  accountId: number
  /** ID numérico de la ubicación/bodega de origen en Zipnova. */
  originId: number
  /** Autenticación básica HTTP (cuenta única): API Token. */
  apiToken?: string
  /** Autenticación básica HTTP (cuenta única): API Secret. */
  apiSecret?: string
  /** Autenticación OAuth2 Bearer (multi-tenant / partners). Tiene prioridad sobre Basic Auth. */
  accessToken?: string
  /** Override opcional de URL base (ej. para pruebas). */
  baseUrl?: string
  /** Identificador de origen para el Motor de Reglas de Zipnova (por defecto "ia-erp-medusa"). */
  source?: string
  /** Unidad de peso en Medusa ("g" por defecto, o "kg"). */
  weightUnit?: "g" | "kg"
  /** Peso por defecto en gramos cuando un producto no tiene peso configurado (por defecto 1000g). */
  defaultWeightGrams?: number
  /** Dimensiones por defecto en cm cuando un producto no tiene medidas. */
  defaultHeightCm?: number
  defaultWidthCm?: number
  defaultLengthCm?: number
  /** Documento de respaldo si el checkout no captura RUT/DNI/RFC del comprador (opcional). */
  defaultDocument?: string
  /** Timeout HTTP en ms (por defecto 15000). */
  timeoutMs?: number
  /** Precio de respaldo opcional si Zipnova falla en checkout. Si no se define, falla explícitamente. */
  fallbackPrice?: number
  /** Implementación de fetch opcional para pruebas. */
  fetchImpl?: typeof fetch
}

type PublicOptions = Omit<ZipnovaFulfillmentOptions, "apiToken" | "apiSecret" | "accessToken" | "fetchImpl">

const SERVICE_TYPES_SOPORTADOS = new Set(["standard_delivery", "pickup_point", "urgent_delivery"])
const LOGISTIC_TYPES_PERMITIDOS = new Set(["crossdock", "carrier_dropoff", "xd_dropoff", "carrier_pickup", "self_service"])
const MAX_DOCUMENT_LEN = 64

function validarHttpUrl(raw: string | null | undefined): string {
  const s = (raw ?? "").trim()
  if (!s) return ""
  try {
    const u = new URL(s)
    if ((u.protocol === "https:" || u.protocol === "http:") && u.hostname) {
      return u.toString()
    }
  } catch {
    // URL inválida
  }
  return ""
}

function leerEnteroPositivo(v: unknown): number | undefined {
  const n = Number(v)
  return Number.isInteger(n) && n > 0 ? n : undefined
}

function leerLogisticType(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined
  const clean = v.trim()
  return LOGISTIC_TYPES_PERMITIDOS.has(clean) ? clean : undefined
}

function leerNumeroFinito(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v)
    if (Number.isFinite(n)) return n
  }
  if (v && typeof v === "object" && "numeric" in (v as Record<string, unknown>)) {
    const n = Number((v as Record<string, unknown>).numeric)
    if (Number.isFinite(n)) return n
  }
  return undefined
}

export class ZipnovaFulfillmentProviderService extends AbstractFulfillmentProviderService {
  static identifier = "zipnova"

  protected readonly logger_: Logger
  protected readonly options_: PublicOptions
  protected readonly country_: PaisZipnova
  protected readonly client_: ZipnovaClient
  protected readonly defaults_: DimensionesDefecto

  static validateOptions(options: Record<string, unknown>): void {
    const country = typeof options.country === "string" ? options.country : ""
    try {
      normalizarPaisZipnova(country)
    } catch (err) {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, (err as Error).message)
    }
    const accountId = Number(options.accountId)
    const originId = Number(options.originId)
    if (!Number.isInteger(accountId) || accountId <= 0) {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, "zipnova: options.accountId debe ser un entero > 0")
    }
    if (!Number.isInteger(originId) || originId <= 0) {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, "zipnova: options.originId debe ser un entero > 0")
    }
    const hasOAuth = typeof options.accessToken === "string" && options.accessToken.trim().length > 0
    const hasBasic =
      typeof options.apiToken === "string" &&
      options.apiToken.trim().length > 0 &&
      typeof options.apiSecret === "string" &&
      options.apiSecret.trim().length > 0
    if (!hasOAuth && !hasBasic) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "zipnova: configure accessToken (OAuth2) o apiToken + apiSecret (Basic Auth)"
      )
    }
    if (options.fallbackPrice !== undefined) {
      const fb = Number(options.fallbackPrice)
      if (!Number.isFinite(fb) || fb < 0) {
        throw new MedusaError(MedusaError.Types.INVALID_DATA, "zipnova: options.fallbackPrice debe ser un número >= 0")
      }
    }
  }

  constructor({ logger }: InjectedDependencies, options: ZipnovaFulfillmentOptions) {
    super()
    ZipnovaFulfillmentProviderService.validateOptions(options as unknown as Record<string, unknown>)
    this.logger_ = logger
    // Nunca retener credenciales crudas ni fetchImpl en this.options_.
    const { apiToken, apiSecret, accessToken, fetchImpl, ...publicOpts } = options
    this.options_ = publicOpts
    this.country_ = normalizarPaisZipnova(options.country)
    const baseUrl = publicOpts.baseUrl?.trim() || PAISES_ZIPNOVA[this.country_].api_base
    this.client_ = new ZipnovaClient({
      baseUrl,
      country: this.country_,
      apiToken,
      apiSecret,
      accessToken,
      source: publicOpts.source,
      timeoutMs: publicOpts.timeoutMs,
      fetchImpl,
    })
    this.defaults_ = {
      weightGrams:
        publicOpts.defaultWeightGrams && publicOpts.defaultWeightGrams > 0
          ? Math.round(publicOpts.defaultWeightGrams)
          : DIMENSIONES_DEFECTO.weightGrams,
      heightCm:
        publicOpts.defaultHeightCm && publicOpts.defaultHeightCm > 0
          ? Math.round(publicOpts.defaultHeightCm)
          : DIMENSIONES_DEFECTO.heightCm,
      widthCm:
        publicOpts.defaultWidthCm && publicOpts.defaultWidthCm > 0
          ? Math.round(publicOpts.defaultWidthCm)
          : DIMENSIONES_DEFECTO.widthCm,
      lengthCm:
        publicOpts.defaultLengthCm && publicOpts.defaultLengthCm > 0
          ? Math.round(publicOpts.defaultLengthCm)
          : DIMENSIONES_DEFECTO.lengthCm,
      weightUnit: publicOpts.weightUnit === "kg" ? "kg" : "g",
    }
  }

  toJSON(): Record<string, unknown> {
    return {
      identifier: ZipnovaFulfillmentProviderService.identifier,
      country: this.country_,
      accountId: this.options_.accountId,
      originId: this.options_.originId,
      client: this.client_.toJSON(),
    }
  }

  [inspect.custom](): string {
    return `ZipnovaFulfillmentProviderService{country="${this.country_}", accountId=${this.options_.accountId}, originId=${this.options_.originId}}`
  }

  async getFulfillmentOptions(): Promise<FulfillmentOption[]> {
    return [
      {
        id: "zipnova-standard-delivery",
        name: "Zipnova — Despacho a domicilio",
        service_type: "standard_delivery",
      },
      {
        id: "zipnova-pickup-point",
        name: "Zipnova — Retiro en punto / sucursal",
        service_type: "pickup_point",
      },
      {
        id: "zipnova-urgent-delivery",
        name: "Zipnova — Envío urgente / mismo día",
        service_type: "urgent_delivery",
      },
    ]
  }

  async validateOption(data: Record<string, unknown>): Promise<boolean> {
    const svc = typeof data.service_type === "string" ? data.service_type.trim() : ""
    return SERVICE_TYPES_SOPORTADOS.has(svc)
  }

  async canCalculate(data: CreateShippingOptionDTO): Promise<boolean> {
    const wrapped = (data as unknown as Record<string, unknown>) ?? {}
    const raw = (wrapped.data ?? wrapped) as Record<string, unknown>
    return this.validateOption(raw)
  }

  async validateFulfillmentData(
    optionData: Record<string, unknown>,
    data: Record<string, unknown>,
    _context: ValidateFulfillmentDataContext
  ): Promise<Record<string, unknown>> {
    // optionData (fijado por el administrador) siempre tiene precedencia sobre data del checkout.
    const opt = optionData ?? {}
    const clientData = data ?? {}

    const serviceType =
      (typeof opt.service_type === "string" && opt.service_type.trim()) ||
      (typeof clientData.service_type === "string" && clientData.service_type.trim()) ||
      "standard_delivery"

    if (!SERVICE_TYPES_SOPORTADOS.has(serviceType)) {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, `zipnova: service_type no soportado "${serviceType}"`)
    }

    const sanitized: Record<string, unknown> = {
      service_type: serviceType,
    }
    const logisticType = leerLogisticType(opt.logistic_type) ?? leerLogisticType(clientData.logistic_type)
    if (logisticType) {
      sanitized.logistic_type = logisticType
    }
    const carrierId = leerEnteroPositivo(opt.carrier_id) ?? leerEnteroPositivo(clientData.carrier_id)
    if (carrierId) {
      sanitized.carrier_id = carrierId
    }
    if (serviceType === "pickup_point") {
      const pointId = leerEnteroPositivo(opt.point_id) ?? leerEnteroPositivo(clientData.point_id)
      if (pointId) {
        sanitized.point_id = pointId
      }
    }
    if (typeof clientData.recipient_document === "string") {
      const doc = clientData.recipient_document.trim()
      if (doc.length > MAX_DOCUMENT_LEN) {
        throw new MedusaError(
          MedusaError.Types.INVALID_DATA,
          `zipnova: recipient_document excede ${MAX_DOCUMENT_LEN} caracteres`
        )
      }
      if (doc) {
        sanitized.recipient_document = doc
      }
    }
    return sanitized
  }

  async calculatePrice(
    optionData: CalculateShippingOptionPriceDTO["optionData"],
    data: CalculateShippingOptionPriceDTO["data"],
    context: CalculateShippingOptionPriceDTO["context"]
  ): Promise<CalculatedShippingOptionPrice> {
    const opt = (optionData ?? {}) as Record<string, unknown>
    const methodData = (data ?? {}) as Record<string, unknown>
    const ctx = (context ?? {}) as Record<string, unknown>
    const addr = (ctx.shipping_address ?? {}) as Record<string, unknown>
    const city = String(addr.city ?? "").trim()
    const state = String(addr.province ?? addr.state ?? "").trim()
    const zipcode = String(addr.postal_code ?? "").trim()

    // optionData (admin) siempre precede a methodData (checkout).
    const serviceType =
      (typeof opt.service_type === "string" && opt.service_type.trim()) ||
      (typeof methodData.service_type === "string" && methodData.service_type.trim()) ||
      "standard_delivery"
    const logisticType = leerLogisticType(opt.logistic_type) ?? leerLogisticType(methodData.logistic_type)
    const carrierId = leerEnteroPositivo(opt.carrier_id) ?? leerEnteroPositivo(methodData.carrier_id)

    if (!city || !state) {
      if (this.options_.fallbackPrice !== undefined) {
        return {
          calculated_amount: this.options_.fallbackPrice,
          is_calculated_price_tax_inclusive: true,
        }
      }
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "zipnova: dirección de envío requiere ciudad y región/provincia para cotizar"
      )
    }

    const items = Array.isArray(ctx.items)
      ? mapearItemsMedusaAZipnova(ctx.items as never[], this.defaults_)
      : mapearItemsMedusaAZipnova(undefined, this.defaults_)
    const declaredValue = calcularValorDeclarado(
      Array.isArray(ctx.items) ? (ctx.items as never[]) : undefined,
      leerNumeroFinito(ctx.subtotal)
    )

    try {
      const resp = await this.client_.cotizar({
        account_id: this.options_.accountId,
        origin_id: this.options_.originId,
        destination: {
          city,
          state,
          ...(zipcode ? { zipcode } : {}),
        },
        declared_value: declaredValue,
        items,
        service_type: serviceType,
        ...(logisticType ? { logistic_type: logisticType } : {}),
      })

      const pool: ZipnovaQuoteOption[] = Array.isArray(resp.all_results)
        ? resp.all_results
        : Array.isArray(resp.results)
          ? (resp.results as ZipnovaQuoteOption[])
          : []

      const elegida = seleccionarMejorCotizacion(pool, { serviceType, logisticType, carrierId })
      if (!elegida) {
        throw new MedusaError(
          MedusaError.Types.NOT_FOUND,
          `zipnova: sin opciones seleccionables para ${city}, ${state} (${serviceType})`
        )
      }
      const detalle = detalleMontoCotizacion(elegida)
      if (!detalle) {
        throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, "zipnova: cotización devuelta sin monto")
      }
      return {
        calculated_amount: detalle.amount,
        is_calculated_price_tax_inclusive: detalle.taxInclusive,
      }
    } catch (err) {
      if (this.options_.fallbackPrice !== undefined) {
        this.logger_.warn(
          `zipnova: fallo cotización en vivo para ${city}/${state}, aplicando fallbackPrice: ${(err as Error).message}`
        )
        return {
          calculated_amount: this.options_.fallbackPrice,
          is_calculated_price_tax_inclusive: true,
        }
      }
      throw err
    }
  }

  async createFulfillment(
    data: Record<string, unknown>,
    items: Partial<Omit<FulfillmentItemDTO, "fulfillment">>[],
    order: Partial<FulfillmentOrderDTO> | undefined,
    fulfillment: Partial<Omit<FulfillmentDTO, "provider_id" | "data" | "items">>
  ): Promise<CreateFulfillmentResult> {
    const addr = (order?.shipping_address ?? fulfillment.delivery_address ?? {}) as Record<string, unknown>
    const firstName = String(addr.first_name ?? "").trim()
    const lastName = String(addr.last_name ?? "").trim()
    const fullName = [firstName, lastName].filter(Boolean).join(" ") || "Destinatario"
    const email = String(order?.email ?? "").trim()
    const phone = String(addr.phone ?? "").trim()
    const meta = (addr.metadata ?? {}) as Record<string, unknown>
    const document =
      (typeof data.recipient_document === "string" && data.recipient_document.trim().slice(0, MAX_DOCUMENT_LEN)) ||
      (typeof meta.rut === "string" && meta.rut.trim().slice(0, MAX_DOCUMENT_LEN)) ||
      (typeof meta.document === "string" && meta.document.trim().slice(0, MAX_DOCUMENT_LEN)) ||
      (typeof meta.dni === "string" && meta.dni.trim().slice(0, MAX_DOCUMENT_LEN)) ||
      this.options_.defaultDocument?.trim().slice(0, MAX_DOCUMENT_LEN) ||
      ""

    if (!email || !phone || !document) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "zipnova: para crear el envío se requiere email, teléfono y documento del destinatario (metadata.rut/document o defaultDocument)"
      )
    }

    const serviceType =
      typeof data.service_type === "string" && SERVICE_TYPES_SOPORTADOS.has(data.service_type.trim())
        ? data.service_type.trim()
        : "standard_delivery"
    const logisticType = leerLogisticType(data.logistic_type)
    const carrierId = leerEnteroPositivo(data.carrier_id)
    const pointId = serviceType === "pickup_point" ? leerEnteroPositivo(data.point_id) : undefined
    if (serviceType === "pickup_point" && !pointId) {
      throw new MedusaError(MedusaError.Types.INVALID_DATA, "zipnova: pickup_point requiere point_id > 0")
    }

    const { street, street_number } = dividirCalleYNumero(String(addr.address_1 ?? ""))
    const streetExtras = String(addr.address_2 ?? "").trim() || undefined
    const city = String(addr.city ?? "").trim()
    const state = String(addr.province ?? "").trim()
    const zipcode = String(addr.postal_code ?? "").trim()

    const externalId = [order?.display_id ?? order?.id ?? "ord", fulfillment.id ?? "ful"]
      .map((s) => String(s).trim())
      .filter(Boolean)
      .join("-")

    // Cruza los ítems del fulfillment contra order.items para conservar peso, dimensiones y unit_price reales.
    const orderItems = Array.isArray((order as Record<string, unknown> | undefined)?.items)
      ? ((order as Record<string, unknown>).items as Array<Record<string, unknown>>)
      : []
    const orderByLineId = new Map<string, Record<string, unknown>>()
    const orderBySku = new Map<string, Record<string, unknown>>()
    for (const oi of orderItems) {
      if (typeof oi.id === "string" && oi.id) orderByLineId.set(oi.id, oi)
      const oiSku =
        (typeof (oi.variant as Record<string, unknown> | undefined)?.sku === "string" &&
          String((oi.variant as Record<string, unknown>).sku).trim()) ||
        (typeof oi.variant_sku === "string" && oi.variant_sku.trim()) ||
        (typeof oi.sku === "string" && oi.sku.trim()) ||
        ""
      if (oiSku) orderBySku.set(oiSku, oi)
    }

    const enrichedItems = items.map((it) => {
      const lineId = typeof it.line_item_id === "string" ? it.line_item_id : ""
      const sku = typeof it.sku === "string" ? it.sku.trim() : ""
      const matched = (lineId && orderByLineId.get(lineId)) || (sku && orderBySku.get(sku)) || undefined
      return {
        title: it.title ?? (typeof matched?.title === "string" ? matched.title : undefined),
        quantity: leerNumeroFinito(it.quantity) ?? 1,
        unit_price: leerNumeroFinito(matched?.unit_price),
        sku: sku || undefined,
        variant: (matched?.variant as Record<string, unknown> | undefined) ?? undefined,
        product: (matched?.product as Record<string, unknown> | undefined) ?? undefined,
      }
    })

    const zipItems = mapearItemsMedusaAZipnova(enrichedItems as never[], this.defaults_)
    const lineDeclared = enrichedItems.some((e) => typeof e.unit_price === "number" && e.unit_price > 0)
      ? calcularValorDeclarado(enrichedItems as never[])
      : undefined
    const declaredValue = calcularValorDeclarado(
      undefined,
      lineDeclared ?? leerNumeroFinito((order as Record<string, unknown> | undefined)?.subtotal)
    )

    const created = await this.client_.crearEnvio({
      account_id: this.options_.accountId,
      origin_id: this.options_.originId,
      external_id: externalId,
      service_type: serviceType,
      ...(logisticType ? { logistic_type: logisticType } : {}),
      ...(carrierId ? { carrier_id: carrierId } : {}),
      declared_value: declaredValue,
      prevent_duplicates: true,
      destination: {
        name: fullName,
        document,
        email,
        phone,
        ...(pointId
          ? { point_id: pointId }
          : {
              street,
              street_number,
              ...(streetExtras ? { street_extras: streetExtras } : {}),
              city,
              state,
              ...(zipcode ? { zipcode } : {}),
            }),
      },
      items: zipItems,
    })

    const trackingNumber = created.carrier_tracking_id || created.delivery_id || String(created.id)
    const trackingUrl = validarHttpUrl(created.tracking_external) || validarHttpUrl(created.carrier_tracking_url)

    return {
      data: {
        zipnova_shipment_id: created.id,
        external_id: created.external_id ?? externalId,
        country: this.country_,
        status: created.status ?? "new",
        status_name: created.status_name ?? "",
        carrier_id: created.carrier?.id ?? carrierId ?? null,
        carrier_name: created.carrier?.name ?? "",
        logistic_type: created.logistic_type ?? logisticType ?? "",
        service_type: created.service_type ?? serviceType,
        tracking_number: trackingNumber,
        tracking_url: trackingUrl,
        price_incl_tax: created.price_incl_tax ?? created.price ?? null,
      },
      labels: [
        {
          tracking_number: trackingNumber,
          tracking_url: trackingUrl,
          label_url: trackingUrl,
        },
      ],
    }
  }

  async cancelFulfillment(data: Record<string, unknown>): Promise<Record<string, unknown>> {
    const shipmentId = Number(data?.zipnova_shipment_id)
    if (!Number.isInteger(shipmentId) || shipmentId <= 0) {
      return { cancelled: false, reason: "no_zipnova_shipment_id" }
    }
    const res = await this.client_.cancelarEnvio(shipmentId, false)
    return {
      cancelled: Boolean(res.success),
      zipnova_shipment_id: res.shipment_id,
      result: res.result ?? "",
    }
  }

  async createReturnFulfillment(_fulfillment: Record<string, unknown>): Promise<CreateFulfillmentResult> {
    throw new MedusaError(
      MedusaError.Types.NOT_ALLOWED,
      "zipnova: devoluciones automáticas requieren flujo de devolución con dirección de origen verificada"
    )
  }
}

export default ZipnovaFulfillmentProviderService
