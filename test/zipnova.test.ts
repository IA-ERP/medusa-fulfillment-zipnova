import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash, createHmac } from "node:crypto"
import { createServer } from "node:http"
import { inspect } from "node:util"
import { PAISES_ZIPNOVA, esPaisZipnova, normalizarPaisZipnova } from "../src/lib/pais.ts"
import { ZipnovaApiError, ZipnovaClient, verificarFirmaCarrierHub } from "../src/lib/cliente.ts"
import {
  calcularValorDeclarado,
  dividirCalleYNumero,
  mapearItemsMedusaAZipnova,
  seleccionarMejorCotizacion,
} from "../src/lib/paquetes.ts"

test("países soportados AR/CL/MX y rechazo de países fuera de Zipnova", () => {
  assert.equal(PAISES_ZIPNOVA.CL.api_base, "https://api.zipnova.cl/v2")
  assert.equal(PAISES_ZIPNOVA.AR.api_base, "https://api.zipnova.com.ar/v2")
  assert.equal(PAISES_ZIPNOVA.MX.api_base, "https://api.zipnova.com.mx/v2")
  assert.equal(esPaisZipnova("CL"), true)
  assert.equal(esPaisZipnova("BR"), false)
  assert.equal(normalizarPaisZipnova(" cl "), "CL")
  assert.throws(() => normalizarPaisZipnova("BR"))
})

test("dividirCalleYNumero y mapearItemsMedusaAZipnova", () => {
  assert.deepEqual(dividirCalleYNumero("Av. Las Industrias 4483"), { street: "Av. Las Industrias", street_number: "4483" })
  assert.deepEqual(dividirCalleYNumero("Camino El Cruceral"), { street: "Camino El Cruceral", street_number: "S/N" })

  const items = mapearItemsMedusaAZipnova(
    [{ title: "Calefont 10L", quantity: 2, variant: { sku: "CAL-10", weight: 12, height: 65, width: 38, length: 24 } }],
    { weightGrams: 1000, heightCm: 15, widthCm: 20, lengthCm: 25, weightUnit: "kg" }
  )
  assert.equal(items.length, 2)
  assert.equal(items[0].weight, 12000)
  assert.equal(items[0].sku, "CAL-10")
  assert.equal(calcularValorDeclarado([{ quantity: 2, unit_price: 219990 }]), 439980)

  // M1: no truncar silenciosamente a 200; > 1000 lanza error explícito
  assert.throws(() => mapearItemsMedusaAZipnova([{ title: "Item", quantity: 1001 }]), /1000/)
  assert.equal(mapearItemsMedusaAZipnova([{ title: "Item", quantity: 250 }]).length, 250)
})

test("seleccionarMejorCotizacion ignora no seleccionables y elige menor precio", () => {
  const chosen = seleccionarMejorCotizacion(
    [
      {
        selectable: false,
        logistic_type: "self_service",
        carrier: { id: 1, name: "NoDisp" },
        service_type: { id: 1, code: "standard_delivery", name: "Std" },
        amounts: { price_incl_tax: 1000 },
      },
      {
        selectable: true,
        logistic_type: "self_service",
        carrier: { id: 901, name: "Flota Propia Facilísimo" },
        service_type: { id: 1, code: "standard_delivery", name: "Std" },
        amounts: { price_incl_tax: 89990 },
      },
      {
        selectable: true,
        logistic_type: "carrier_dropoff",
        carrier: { id: 2, name: "Caro" },
        service_type: { id: 1, code: "standard_delivery", name: "Std" },
        amounts: { price_incl_tax: 120000 },
      },
    ],
    { serviceType: "standard_delivery" }
  )
  assert.equal(chosen?.carrier.id, 901)
})

test("ZipnovaClient redacta secretos en JSON e inspect y valida HMAC Carrier Hub", () => {
  const c1 = new ZipnovaClient({ country: "CL", apiToken: "tok-super-secret", apiSecret: "pass-super-secret" })
  assert.equal(JSON.stringify(c1).includes("tok-super-secret"), false)
  assert.equal(JSON.stringify(c1).includes("pass-super-secret"), false)
  assert.equal(inspect(c1).includes("tok-super-secret"), false)

  const c2 = new ZipnovaClient({ country: "CL", accessToken: "oauth-bearer-secret" })
  assert.equal(JSON.stringify(c2).includes("oauth-bearer-secret"), false)
  assert.equal(inspect(c2).includes("oauth-bearer-secret"), false)

  const secret = "carrier-hmac-secret"
  const body = '{"event":"new","shipment_id":42}'
  const sig = createHmac("sha256", secret).update(body).digest("hex")
  assert.equal(verificarFirmaCarrierHub(secret, body, sig), true)
  assert.equal(verificarFirmaCarrierHub(secret, body, `sha256=${sig.toUpperCase()}`), true)
  assert.equal(verificarFirmaCarrierHub(secret, body, "deadbeef"), false)
  assert.equal(verificarFirmaCarrierHub("", body, sig), false)
})

test("ZipnovaClient y ZipnovaFulfillmentProviderService ciclo completo contra servidor mock HTTP", async () => {
  const pdfBytes = Buffer.from("%PDF-1.4\nzipnova-medusa-label\n")
  const pdfSha = createHash("sha256").update(pdfBytes).digest("hex")
  const seenAuth: string[] = []

  let lastCreateBody: Record<string, unknown> | null = null
  const server = createServer((req, res) => {
    seenAuth.push(req.headers.authorization ?? "")
    const chunks: Buffer[] = []
    req.on("data", (c) => chunks.push(c))
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8")
      if (req.method === "POST" && req.url === "/v2/shipments/quote") {
        const body = JSON.parse(rawBody)
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(
          JSON.stringify({
            sorted_by: "price",
            declared_value: body.declared_value,
            all_results: [
              {
                selectable: true,
                logistic_type: "self_service",
                carrier: { id: 901, name: "Flota Propia Facilísimo" },
                service_type: { id: 1, code: "standard_delivery", name: "Despacho + Instalación" },
                amounts: { price: 89990, price_incl_tax: 89990 },
              },
            ],
          })
        )
        return
      }
      if (req.method === "POST" && req.url === "/v2/shipments") {
        const body = JSON.parse(rawBody)
        lastCreateBody = body
        assert.equal(body.prevent_duplicates, true)
        res.writeHead(201, { "Content-Type": "application/json" })
        res.end(
          JSON.stringify({
            id: 3850099,
            external_id: body.external_id,
            carrier_tracking_id: "FAC-3850099",
            status: "new",
            status_name: "Nuevo",
            logistic_type: "self_service",
            service_type: body.service_type,
            carrier: { id: 901, name: "Flota Propia Facilísimo" },
            tracking_external: body.external_id === "xss-ful" ? "javascript:alert(1)" : "https://track.zipnova.cl/3850099",
            price_incl_tax: 89990,
          })
        )
        return
      }
      if (req.method === "POST" && req.url === "/v2/shipments/3850099/cancel") {
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ shipment_id: 3850099, success: true, result: "cancelled" }))
        return
      }
      if (req.method === "GET" && req.url === "/v2/shipments/3850099/label.pdf?no_status_change=1") {
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ format: "pdf", body: pdfBytes.toString("base64") }))
        return
      }
      if (req.method === "GET" && req.url === "/v2/shipments/999/label.pdf?no_status_change=1") {
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ format: "pdf", body: "not!valid*base64@@@" }))
        return
      }
      if (req.method === "GET" && req.url === "/v2/shipments/302") {
        res.writeHead(302, { Location: "http://127.0.0.1:9/evil" })
        res.end()
        return
      }
      if (req.method === "GET" && req.url === "/v2/shipments/502") {
        res.writeHead(502, { "Content-Type": "text/html" })
        res.end("<html>" + "X".repeat(2000) + "</html>")
        return
      }
      res.writeHead(404, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ message: "not found" }))
    })
  })

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  const addr = server.address() as { port: number }
  const baseUrl = `http://127.0.0.1:${addr.port}/v2`

  try {
    // 1. Pruebas de seguridad del cliente (descarga sin base64, no-redirect, truncado 502)
    const client = new ZipnovaClient({ baseUrl, accessToken: "oauth-tok-1" })
    const doc = await client.descargarDocumento(3850099, "label", "pdf", true)
    assert.equal(doc.sha256, pdfSha)
    assert.equal(Buffer.from(doc.bytes).toString("utf8"), pdfBytes.toString("utf8"))
    assert.equal(JSON.stringify(doc).includes(pdfBytes.toString("base64")), false)
    assert.equal(inspect(doc).includes("ZipnovaDocument"), true)

    // M2: base64 mal formado se rechaza explícitamente
    await assert.rejects(() => client.descargarDocumento(999, "label", "pdf", true), /base64/)

    await assert.rejects(() => client.obtenerEnvio(302))
    await assert.rejects(
      () => client.obtenerEnvio(502),
      (err: unknown) => err instanceof ZipnovaApiError && err.statusCode === 502 && err.responseSnippet.length <= 400
    )

    // 2. Prueba end-to-end del export raíz y proveedor compilado de Medusa v2 (.medusa/server)
    const rootMod = await import("../.medusa/server/src/index.js")
    assert.equal(typeof rootMod.ZipnovaClient, "function")
    assert.equal(typeof rootMod.verificarFirmaCarrierHub, "function")
    const ZipnovaProvider = rootMod.ZipnovaFulfillmentProviderService
    const logger = { info() {}, warn() {}, error() {}, debug() {} }
    const provider = new ZipnovaProvider(
      { logger },
      {
        country: "CL",
        accountId: 11600,
        originId: 501,
        apiToken: "basic-tok",
        apiSecret: "basic-sec",
        baseUrl,
      }
    )

    // H2: proveedor nunca retiene ni expone credenciales crudas
    assert.equal(JSON.stringify(provider).includes("basic-sec"), false)
    assert.equal(inspect(provider).includes("basic-sec"), false)
    assert.equal("apiSecret" in (provider as unknown as { options_: Record<string, unknown> }).options_, false)

    const options = await provider.getFulfillmentOptions()
    assert.equal(options.length, 3)
    assert.equal(await provider.validateOption({ service_type: "standard_delivery" }), true)
    assert.equal(await provider.validateOption({ service_type: "invalido" }), false)
    assert.equal(await provider.canCalculate({ data: { service_type: "standard_delivery" } }), true)

    // H1: optionData (admin) tiene precedencia sobre data del checkout y bloquea point_id en standard_delivery
    const validated = await provider.validateFulfillmentData(
      { service_type: "standard_delivery", logistic_type: "self_service", carrier_id: 901 },
      { logistic_type: "carrier_dropoff", carrier_id: 2, point_id: 777, accountId: 999999, apiSecret: "hacked" },
      {}
    )
    assert.deepEqual(validated, { service_type: "standard_delivery", logistic_type: "self_service", carrier_id: 901 })

    const price = await provider.calculatePrice(
      { service_type: "standard_delivery" },
      {},
      {
        subtotal: 219990,
        shipping_address: { city: "Ñuñoa", province: "Región Metropolitana", postal_code: "7750000" },
        items: [{ title: "Calefont 10L", quantity: 1, unit_price: 219990, variant: { weight: 12000, height: 65, width: 38, length: 24 } }],
      }
    )
    assert.deepEqual(price, { calculated_amount: 89990, is_calculated_price_tax_inclusive: true })

    // H3: createFulfillment cruza items contra order.items para conservar peso/medidas y declared_value reales
    const created = await provider.createFulfillment(
      { service_type: "standard_delivery", logistic_type: "self_service", carrier_id: 901 },
      [{ title: "Aire Acondicionado 12000 BTU", quantity: 1, sku: "AC-12K", line_item_id: "li_ac_1" }],
      {
        id: "order_01",
        display_id: 1001,
        email: "cliente@example.cl",
        items: [
          {
            id: "li_ac_1",
            title: "Aire Acondicionado 12000 BTU",
            unit_price: 449990,
            variant: { sku: "AC-12K", weight: 38000, height: 60, width: 90, length: 40 },
          },
        ],
        shipping_address: {
          first_name: "Ana",
          last_name: "Rojas",
          phone: "+56912345678",
          address_1: "Av. Irarrázaval 1500",
          city: "Ñuñoa",
          province: "Región Metropolitana",
          postal_code: "7750000",
          metadata: { rut: "12.345.678-9" },
        },
      },
      { id: "ful_01" }
    )
    assert.equal(created.data.zipnova_shipment_id, 3850099)
    assert.equal(created.data.tracking_number, "FAC-3850099")
    assert.equal(created.labels.length, 1)
    assert.equal(created.labels[0].tracking_url, "https://track.zipnova.cl/3850099")
    assert.equal(lastCreateBody?.declared_value, 449990)
    const sentItems = lastCreateBody?.items as Array<Record<string, unknown>>
    assert.equal(sentItems[0].weight, 38000)
    assert.equal(sentItems[0].width, 90)

    // H1: tracking_external con javascript: se descarta (no XSS)
    const xssRes = await provider.createFulfillment(
      { service_type: "standard_delivery" },
      [{ title: "Item", quantity: 1 }],
      {
        id: "xss",
        email: "cliente@example.cl",
        shipping_address: {
          first_name: "Ana",
          phone: "+56912345678",
          address_1: "Av. Irarrázaval 1500",
          city: "Ñuñoa",
          province: "RM",
          metadata: { rut: "12.345.678-9" },
        },
      },
      { id: "ful" }
    )
    assert.equal(xssRes.data.tracking_url, "")
    assert.equal(xssRes.labels[0].tracking_url, "")

    const cancelled = await provider.cancelFulfillment(created.data)
    assert.equal(cancelled.cancelled, true)
    assert.equal(cancelled.zipnova_shipment_id, 3850099)

    assert.equal(seenAuth[0], "Bearer oauth-tok-1")
    assert.equal(seenAuth[seenAuth.length - 1].startsWith("Basic "), true)
  } finally {
    server.close()
  }
})
