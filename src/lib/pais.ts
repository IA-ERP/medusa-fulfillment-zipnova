// Países soportados oficialmente por Zipnova Shipping API v2.
// Referencia: https://docs.zipnova.com/envios/principios/urls-y-autenticacion.md

export const PAISES_ZIPNOVA = {
  AR: { api_base: "https://api.zipnova.com.ar/v2", moneda: "ars", site_id: "MLA" },
  CL: { api_base: "https://api.zipnova.cl/v2", moneda: "clp", site_id: "MLC" },
  MX: { api_base: "https://api.zipnova.com.mx/v2", moneda: "mxn", site_id: "MLM" },
} as const

export type PaisZipnova = keyof typeof PAISES_ZIPNOVA
export type DatosPaisZipnova = (typeof PAISES_ZIPNOVA)[PaisZipnova]

export function esPaisZipnova(valor: string): valor is PaisZipnova {
  return Object.prototype.hasOwnProperty.call(PAISES_ZIPNOVA, valor)
}

export function normalizarPaisZipnova(valor: string): PaisZipnova {
  const up = valor.trim().toUpperCase()
  if (esPaisZipnova(up)) {
    return up
  }
  throw new Error(`zipnova: país no soportado "${valor}" (use AR, CL o MX)`)
}
