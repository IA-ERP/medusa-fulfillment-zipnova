// Cliente HTTP puro para Zipnova Shipping API v2 (AR / CL / MX) sin dependencias externas.
// Soporta Basic Auth (API Token + API Secret) y OAuth2 Bearer, sin seguir redirecciones 3xx,
// con límites de lectura, redacción de secretos y decodificación inmediata de documentos (cero base64).
import { createHash, createHmac, timingSafeEqual } from "node:crypto"
import { inspect } from "node:util"

export const MAX_ZIPNOVA_JSON_BYTES = 1 * 1024 * 1024 // 1 MiB
export const MAX_ZIPNOVA_DOC_BYTES = 10 * 1024 * 1024 // 10 MiB decodificados
const MAX_ZIPNOVA_DOC_WIRE_BYTES = Math.ceil((MAX_ZIPNOVA_DOC_BYTES * 4) / 3) + 64 * 1024
const MAX_ERROR_CHARS = 400

export const ZIPNOVA_BASE_URLS = {
  AR: "https://api.zipnova.com.ar/v2",
  CL: "https://api.zipnova.cl/v2",
  MX: "https://api.zipnova.com.mx/v2",
} as const

export type ZipnovaClientConfig = {
  baseUrl?: string
  country?: keyof typeof ZIPNOVA_BASE_URLS
  apiToken?: string
  apiSecret?: string
  accessToken?: string
  source?: string
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

export type ZipnovaQuoteDestination = {
  id?: number
  city?: string
  state?: string
  zipcode?: string
  street?: string
  street_number?: string
}

export type ZipnovaItem = {
  sku?: string
  weight?: number // gramos (10..10_000_000)
  height?: number // cm (1..5000)
  width?: number // cm (1..5000)
  length?: number // cm (1..5000)
  description?: string
  classification_id?: number | string
  must_keep_vertical?: boolean
}

export type ZipnovaPackage = {
  sku?: string
  sku_id?: number
  weight?: number // gramos
  height?: number // cm
  width?: number // cm
  length?: number // cm
  description_1?: string
  description_2?: string
  description_3?: string
  classification_id?: number | string
}

export type ZipnovaQuoteRequest = {
  account_id: number
  origin_id?: number
  source?: string
  destination: ZipnovaQuoteDestination
  declared_value: number
  items?: ZipnovaItem[]
  packages?: ZipnovaPackage[]
  type_packaging?: string
  logistic_type?: string
  service_type?: string
  sort_by?: string
  avoid_rules?: boolean
  include_dropoff_points?: boolean
}

export type ZipnovaQuoteOption = {
  selectable: boolean
  impediments?: string[] | null
  logistic_type: string
  carrier: {
    id: number
    name: string
    rating?: number
    logo?: string | null
  }
  service_type: {
    id: number
    code: string
    name: string
    is_urgent?: boolean
  }
  delivery_time?: {
    min?: number
    max?: number
    estimated_delivery?: string
    estimation_expires_at?: string
  }
  amounts: {
    price_shipment?: number
    price_insurance?: number
    price?: number
    price_incl_tax?: number
    seller_price?: number
    seller_price_incl_tax?: number
  }
  tags?: string[]
}

export type ZipnovaQuoteResponse = {
  sorted_by?: string
  declared_value?: number
  results?: unknown
  all_results?: ZipnovaQuoteOption[]
}

export type ZipnovaShipmentDestination = {
  name: string
  document: string
  email: string
  phone: string
  street?: string
  street_number?: string
  street_extras?: string
  city?: string
  state?: string
  zipcode?: string
  point_id?: number
}

export type ZipnovaCreateShipmentRequest = {
  account_id: number
  external_id: string
  service_type: string
  logistic_type?: string
  carrier_id?: number
  sort_by?: string
  origin_id: number
  declared_value: number
  source?: string
  type_packaging?: string
  process_immediately?: boolean
  prevent_duplicates?: boolean
  destination: ZipnovaShipmentDestination
  items?: ZipnovaItem[]
  packages?: ZipnovaPackage[]
}

export type ZipnovaShipment = {
  id: number
  external_id?: string | null
  delivery_id?: string | null
  carrier_tracking_id?: string | null
  account_id?: number
  logistic_type?: string
  service_type?: string
  carrier?: { id: number; name: string }
  status?: string
  status_name?: string
  substatus_code?: string | null
  substatus_name?: string | null
  tracking_external?: string | null
  carrier_tracking_url?: string | null
  declared_value?: number
  price?: number
  price_incl_tax?: number
  created_at?: string
  last_status_at?: string | null
  delivered_at?: string | null
}

export type ZipnovaCancelResponse = {
  shipment_id: number
  success: boolean
  result?: string
}

export type ZipnovaTrackingUpdate = {
  status: string
  substatus?: string
  comment?: string
}

export type ZipnovaDocument = {
  format: string
  bytes: Uint8Array
  sha256: string
  toJSON(): { format: string; sha256: string; byteLength: number }
  [inspect.custom](): string
}

export class ZipnovaApiError extends Error {
  readonly statusCode: number
  readonly method: string
  readonly path: string
  readonly responseSnippet: string

  constructor(statusCode: number, method: string, path: string, message: string, responseSnippet: string) {
    const cleanMsg = truncar(message, MAX_ERROR_CHARS)
    super(cleanMsg ? `zipnova ${method} ${path}: HTTP ${statusCode}: ${cleanMsg}` : `zipnova ${method} ${path}: HTTP ${statusCode}`)
    this.name = "ZipnovaApiError"
    this.statusCode = statusCode
    this.method = method
    this.path = path
    this.responseSnippet = truncar(responseSnippet, MAX_ERROR_CHARS)
  }
}

function truncar(s: string, maxChars: number): string {
  const chars = Array.from(s.trim())
  return chars.length <= maxChars ? chars.join("") : chars.slice(0, maxChars).join("")
}

function validarItemsOPaquetes(items?: ZipnovaItem[], packages?: ZipnovaPackage[]): void {
  const hasItems = Array.isArray(items) && items.length > 0
  const hasPackages = Array.isArray(packages) && packages.length > 0
  if (hasItems && hasPackages) {
    throw new Error("zipnova: indique items o packages, nunca ambos")
  }
  if (!hasItems && !hasPackages) {
    throw new Error("zipnova: debe indicar al menos un item o package")
  }
  if (hasItems) {
    if (items.length > 1000) {
      throw new Error("zipnova: máximo 1000 items por solicitud")
    }
    for (let i = 0; i < items.length; i++) {
      const it = items[i]
      for (const [k, v] of [
        ["weight", it.weight],
        ["height", it.height],
        ["width", it.width],
        ["length", it.length],
      ] as const) {
        if (v !== undefined && (!Number.isFinite(v) || v < 0)) {
          throw new Error(`zipnova: item[${i}].${k} inválido`)
        }
      }
      if (!it.sku?.trim() && (!it.weight || !it.height || !it.width || !it.length)) {
        throw new Error(`zipnova: item[${i}] sin sku requiere weight, height, width y length > 0`)
      }
    }
  }
  if (hasPackages) {
    for (let i = 0; i < packages.length; i++) {
      const p = packages[i]
      for (const [k, v] of [
        ["weight", p.weight],
        ["height", p.height],
        ["width", p.width],
        ["length", p.length],
      ] as const) {
        if (v !== undefined && (!Number.isFinite(v) || v < 0)) {
          throw new Error(`zipnova: package[${i}].${k} inválido`)
        }
      }
      if (!p.sku?.trim() && !(p.sku_id && p.sku_id > 0) && (!p.weight || !p.height || !p.width || !p.length)) {
        throw new Error(`zipnova: package[${i}] sin sku/sku_id requiere weight, height, width y length > 0`)
      }
    }
  }
}

async function leerTextoAcotado(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    return ""
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new Error(`zipnova: respuesta excede límite de ${maxBytes} bytes`)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks).toString("utf8")
}

function extraerMensajeError(rawText: string): string {
  try {
    const parsed = JSON.parse(rawText) as Record<string, unknown>
    for (const key of ["message", "error", "detail"]) {
      const val = parsed[key]
      if (typeof val === "string" && val.trim()) {
        return truncar(val, MAX_ERROR_CHARS)
      }
    }
    if (parsed.errors && typeof parsed.errors === "object") {
      return truncar(JSON.stringify(parsed.errors), MAX_ERROR_CHARS)
    }
  } catch {
    // Respuesta no JSON (ej. HTML 502)
  }
  return truncar(rawText, MAX_ERROR_CHARS)
}

export class ZipnovaClient {
  readonly baseUrl: string
  readonly source: string
  readonly timeoutMs: number
  readonly #apiToken: string
  readonly #apiSecret: string
  readonly #accessToken: string
  readonly #fetchImpl: typeof fetch

  constructor(config: ZipnovaClientConfig) {
    let rawBase = config.baseUrl?.trim()
    if (!rawBase) {
      const c = (config.country ? String(config.country).trim().toUpperCase() : "CL") as keyof typeof ZIPNOVA_BASE_URLS
      if (!Object.prototype.hasOwnProperty.call(ZIPNOVA_BASE_URLS, c)) {
        throw new Error(`zipnova: país no soportado "${String(config.country)}" (use AR, CL o MX)`)
      }
      rawBase = ZIPNOVA_BASE_URLS[c]
    }
    this.baseUrl = rawBase.replace(/\/+$/, "")
    this.source = config.source?.trim() || "ia-erp-medusa"
    this.timeoutMs = config.timeoutMs && config.timeoutMs > 0 ? config.timeoutMs : 15000
    this.#apiToken = config.apiToken?.trim() ?? ""
    this.#apiSecret = config.apiSecret?.trim() ?? ""
    this.#accessToken = config.accessToken?.trim() ?? ""
    this.#fetchImpl = config.fetchImpl ?? fetch
  }

  private authMode(): "oauth2-bearer" | "basic" | "none" {
    if (this.#accessToken) return "oauth2-bearer"
    if (this.#apiToken && this.#apiSecret) return "basic"
    return "none"
  }

  toJSON(): Record<string, unknown> {
    return { baseUrl: this.baseUrl, source: this.source, auth: this.authMode() }
  }

  [inspect.custom](): string {
    return `ZipnovaClient{baseUrl="${this.baseUrl}", source="${this.source}", auth=${this.authMode()}}`
  }

  private authHeader(): string {
    if (this.#accessToken) {
      return `Bearer ${this.#accessToken}`
    }
    if (this.#apiToken && this.#apiSecret) {
      const encoded = Buffer.from(`${this.#apiToken}:${this.#apiSecret}`, "utf8").toString("base64")
      return `Basic ${encoded}`
    }
    throw new Error("zipnova: faltan credenciales (accessToken OAuth2 o apiToken + apiSecret)")
  }

  private async requestJson<T>(
    method: "GET" | "POST" | "PUT",
    path: string,
    body?: unknown,
    maxBytes: number = MAX_ZIPNOVA_JSON_BYTES
  ): Promise<T> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      Authorization: this.authHeader(),
    }
    let payload: string | undefined
    if (body !== undefined) {
      headers["Content-Type"] = "application/json"
      payload = JSON.stringify(body)
    }
    const response = await this.#fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: payload,
      redirect: "error",
      signal: AbortSignal.timeout(this.timeoutMs),
    })
    const text = await leerTextoAcotado(response, maxBytes)
    if (!response.ok) {
      throw new ZipnovaApiError(response.status, method, path, extraerMensajeError(text), text)
    }
    if (!text.trim()) {
      return {} as T
    }
    return JSON.parse(text) as T
  }

  async cotizar(req: ZipnovaQuoteRequest): Promise<ZipnovaQuoteResponse> {
    if (!Number.isInteger(req.account_id) || req.account_id <= 0) {
      throw new Error("zipnova: account_id debe ser un entero > 0")
    }
    if (!Number.isFinite(req.declared_value) || req.declared_value < 0) {
      throw new Error("zipnova: declared_value inválido")
    }
    const hasDestId = typeof req.destination.id === "number" && Number.isInteger(req.destination.id) && req.destination.id > 0
    if (!hasDestId && (!req.destination.city?.trim() || !req.destination.state?.trim())) {
      throw new Error("zipnova: destination requiere id (> 0) o city + state")
    }
    validarItemsOPaquetes(req.items, req.packages)
    return this.requestJson<ZipnovaQuoteResponse>("POST", "/shipments/quote", {
      ...req,
      source: req.source?.trim() || this.source,
    })
  }

  async crearEnvio(req: ZipnovaCreateShipmentRequest): Promise<ZipnovaShipment> {
    if (!Number.isInteger(req.account_id) || req.account_id <= 0 || !Number.isInteger(req.origin_id) || req.origin_id <= 0) {
      throw new Error("zipnova: account_id y origin_id deben ser enteros > 0")
    }
    if (!req.external_id?.trim() || !req.service_type?.trim()) {
      throw new Error("zipnova: external_id y service_type son obligatorios")
    }
    if (!Number.isFinite(req.declared_value) || req.declared_value < 0) {
      throw new Error("zipnova: declared_value inválido")
    }
    const d = req.destination
    if (!d.name?.trim() || !d.document?.trim() || !d.email?.trim() || !d.phone?.trim()) {
      throw new Error("zipnova: destination requiere name, document, email y phone")
    }
    if (!(d.point_id && d.point_id > 0) && (!d.street?.trim() || !d.city?.trim() || !d.state?.trim())) {
      throw new Error("zipnova: destination requiere point_id o street + city + state")
    }
    validarItemsOPaquetes(req.items, req.packages)
    return this.requestJson<ZipnovaShipment>("POST", "/shipments", {
      ...req,
      source: req.source?.trim() || this.source,
      prevent_duplicates: req.prevent_duplicates ?? true,
    })
  }

  async obtenerEnvio(shipmentId: number): Promise<ZipnovaShipment> {
    if (!Number.isInteger(shipmentId) || shipmentId <= 0) {
      throw new Error("zipnova: shipmentId debe ser entero > 0")
    }
    return this.requestJson<ZipnovaShipment>("GET", `/shipments/${shipmentId}`)
  }

  async cancelarEnvio(shipmentId: number, allowRescue = false): Promise<ZipnovaCancelResponse> {
    if (!Number.isInteger(shipmentId) || shipmentId <= 0) {
      throw new Error("zipnova: shipmentId debe ser entero > 0")
    }
    const body = allowRescue ? { allow_rescue: true } : {}
    return this.requestJson<ZipnovaCancelResponse>("POST", `/shipments/${shipmentId}/cancel`, body)
  }

  async actualizarTracking(shipmentId: number, upd: ZipnovaTrackingUpdate): Promise<unknown> {
    if (!Number.isInteger(shipmentId) || shipmentId <= 0) {
      throw new Error("zipnova: shipmentId debe ser entero > 0")
    }
    if (!upd.status?.trim()) {
      throw new Error("zipnova: status es obligatorio")
    }
    return this.requestJson<unknown>("POST", `/shipments/${shipmentId}/tracking`, upd)
  }

  async descargarDocumento(
    shipmentId: number,
    what: "label" | "document",
    format: "pdf" | "zpl",
    noStatusChange = true
  ): Promise<ZipnovaDocument> {
    if (!Number.isInteger(shipmentId) || shipmentId <= 0) {
      throw new Error("zipnova: shipmentId debe ser entero > 0")
    }
    const qs = noStatusChange ? "?no_status_change=1" : ""
    const wire = await this.requestJson<{ body?: string; format?: string }>(
      "GET",
      `/shipments/${shipmentId}/${what}.${format}${qs}`,
      undefined,
      MAX_ZIPNOVA_DOC_WIRE_BYTES
    )
    const encoded = (wire.body ?? "").replace(/\s+/g, "")
    if (!encoded || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
      throw new Error("zipnova: documento base64 vacío o mal formado en respuesta")
    }
    const raw = Buffer.from(encoded, "base64")
    if (raw.byteLength === 0 || raw.byteLength > MAX_ZIPNOVA_DOC_BYTES) {
      throw new Error(`zipnova: tamaño de documento inválido (${raw.byteLength} bytes)`)
    }
    const sha256 = createHash("sha256").update(raw).digest("hex")
    const docFormat = wire.format?.trim().toLowerCase() || format
    const bytes = new Uint8Array(raw)
    return {
      format: docFormat,
      bytes,
      sha256,
      toJSON() {
        return { format: docFormat, sha256, byteLength: bytes.byteLength }
      },
      [inspect.custom]() {
        return `ZipnovaDocument{format="${docFormat}", sha256="${sha256}", byteLength=${bytes.byteLength}}`
      },
    }
  }
}

// Verifica la firma HMAC-SHA256 de callbacks del Carrier Hub de Zipnova en tiempo constante.
export function verificarFirmaCarrierHub(secret: string, rawBody: string | Uint8Array, headerSig?: string | null): boolean {
  const cleanSecret = secret.trim()
  const rawSig = (headerSig ?? "").trim().toLowerCase().replace(/^sha256=/, "")
  if (!cleanSecret || !/^[0-9a-f]{64}$/.test(rawSig)) {
    return false
  }
  const provided = Buffer.from(rawSig, "hex")
  const expected = createHmac("sha256", cleanSecret).update(rawBody).digest()
  return provided.length === expected.length && timingSafeEqual(provided, expected)
}
