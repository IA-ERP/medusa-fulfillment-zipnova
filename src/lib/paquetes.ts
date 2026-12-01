// Conversión pura de direcciones, ítems de carrito/orden y selección de cotizaciones para Zipnova v2.
import type { ZipnovaItem, ZipnovaQuoteOption } from "./cliente"

export type DimensionesDefecto = {
  weightGrams: number
  heightCm: number
  widthCm: number
  lengthCm: number
  weightUnit: "g" | "kg"
}

export const DIMENSIONES_DEFECTO: DimensionesDefecto = {
  weightGrams: 1000,
  heightCm: 15,
  widthCm: 20,
  lengthCm: 25,
  weightUnit: "g",
}

export function dividirCalleYNumero(address1: string): { street: string; street_number: string } {
  const clean = address1.trim().replace(/\s+/g, " ")
  if (!clean) {
    return { street: "", street_number: "" }
  }
  const match = clean.match(/^(.*?)\s+(\d+[a-zA-Z0-9\-\/]*)$/)
  if (match && match[1].trim()) {
    return { street: match[1].trim(), street_number: match[2].trim() }
  }
  return { street: clean, street_number: "S/N" }
}

type MedusaLikeItem = {
  title?: string | null
  quantity?: number | null
  unit_price?: number | null
  variant_sku?: string | null
  sku?: string | null
  variant?: {
    sku?: string | null
    weight?: number | null
    height?: number | null
    width?: number | null
    length?: number | null
  } | null
  product?: {
    weight?: number | null
    height?: number | null
    width?: number | null
    length?: number | null
  } | null
}

function enteroPositivo(valor: number | null | undefined, defecto: number, min: number, max: number): number {
  const n = typeof valor === "number" && Number.isFinite(valor) && valor > 0 ? Math.round(valor) : defecto
  return Math.max(min, Math.min(max, n))
}

export function mapearItemsMedusaAZipnova(
  items: MedusaLikeItem[] | undefined,
  defaults: DimensionesDefecto = DIMENSIONES_DEFECTO
): ZipnovaItem[] {
  if (!items || items.length === 0) {
    return [
      {
        weight: defaults.weightGrams,
        height: defaults.heightCm,
        width: defaults.widthCm,
        length: defaults.lengthCm,
        description: "Pedido",
      },
    ]
  }
  const out: ZipnovaItem[] = []
  for (const item of items) {
    const rawQty = Math.floor(Number(item.quantity ?? 1) || 1)
    const qty = Math.max(1, rawQty)
    if (out.length + qty > 1000) {
      throw new Error("zipnova: el pedido supera el límite de 1000 unidades por envío")
    }
    const rawWeight = item.variant?.weight ?? item.product?.weight
    const weightGrams =
      typeof rawWeight === "number" && Number.isFinite(rawWeight) && rawWeight > 0
        ? defaults.weightUnit === "kg"
          ? Math.round(rawWeight * 1000)
          : Math.round(rawWeight)
        : defaults.weightGrams
    const height = enteroPositivo(item.variant?.height ?? item.product?.height, defaults.heightCm, 1, 5000)
    const width = enteroPositivo(item.variant?.width ?? item.product?.width, defaults.widthCm, 1, 5000)
    const length = enteroPositivo(item.variant?.length ?? item.product?.length, defaults.lengthCm, 1, 5000)
    const sku = (item.variant?.sku ?? item.variant_sku ?? item.sku ?? "").trim() || undefined
    const description = (item.title ?? "").trim() || undefined

    for (let i = 0; i < qty; i++) {
      if (out.length >= 1000) {
        throw new Error("zipnova: el pedido supera el límite de 1000 unidades por envío")
      }
      out.push({
        ...(sku ? { sku } : {}),
        weight: Math.max(10, Math.min(10_000_000, weightGrams)),
        height,
        width,
        length,
        ...(description ? { description } : {}),
      })
    }
  }
  return out
}

export function calcularValorDeclarado(items: MedusaLikeItem[] | undefined, fallbackTotal?: number | null): number {
  if (typeof fallbackTotal === "number" && Number.isFinite(fallbackTotal) && fallbackTotal > 0) {
    return Math.round(fallbackTotal * 100) / 100
  }
  if (!items || items.length === 0) {
    return 1
  }
  let sum = 0
  for (const it of items) {
    const qty = Math.max(1, Number(it.quantity ?? 1) || 1)
    const price = Number(it.unit_price ?? 0)
    if (Number.isFinite(price) && price > 0) {
      sum += price * qty
    }
  }
  return sum > 0 ? Math.round(sum * 100) / 100 : 1
}

export function seleccionarMejorCotizacion(
  options: ZipnovaQuoteOption[] | undefined,
  filtros: { serviceType?: string; logisticType?: string; carrierId?: number }
): ZipnovaQuoteOption | null {
  if (!Array.isArray(options) || options.length === 0) {
    return null
  }
  const candidatas = options.filter((opt) => {
    if (!opt.selectable) return false
    if (filtros.serviceType && opt.service_type?.code !== filtros.serviceType) return false
    if (filtros.logisticType && opt.logistic_type !== filtros.logisticType) return false
    if (filtros.carrierId && opt.carrier?.id !== filtros.carrierId) return false
    const precio = montoCotizacion(opt)
    return precio !== null && precio >= 0
  })
  if (candidatas.length === 0) {
    return null
  }
  candidatas.sort((a, b) => (montoCotizacion(a) ?? Infinity) - (montoCotizacion(b) ?? Infinity))
  return candidatas[0]
}

export function montoCotizacion(opt: ZipnovaQuoteOption): number | null {
  return detalleMontoCotizacion(opt)?.amount ?? null
}

export function detalleMontoCotizacion(opt: ZipnovaQuoteOption): { amount: number; taxInclusive: boolean } | null {
  if (typeof opt.amounts?.price_incl_tax === "number" && Number.isFinite(opt.amounts.price_incl_tax) && opt.amounts.price_incl_tax >= 0) {
    return { amount: Math.round(opt.amounts.price_incl_tax * 100) / 100, taxInclusive: true }
  }
  for (const val of [opt.amounts?.price, opt.amounts?.price_shipment]) {
    if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
      return { amount: Math.round(val * 100) / 100, taxInclusive: false }
    }
  }
  return null
}
