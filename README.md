# `@ia-erp/medusa-fulfillment-zipnova`

Proveedor oficial de **Zipnova Envíos API v2** para **Medusa v2** en **Argentina (`AR`), Chile (`CL`) y México (`MX`)**, creado por [IA ERP](https://ia-erp.cl) para acompañar a [`@ia-erp/medusa-payment-mercadopago`](https://www.npmjs.com/package/@ia-erp/medusa-payment-mercadopago) y los starters open-source de Medusa v2.

## Qué incluye
- **Multi-país nativo (`AR`, `CL`, `MX`):** resuelve automáticamente `api.zipnova.com.ar/v2`, `api.zipnova.cl/v2` y `api.zipnova.com.mx/v2`.
- **Cotización en vivo en checkout (`calculatePrice`):** consulta `POST /v2/shipments/quote` con ítems, dimensiones y destino del carrito, seleccionando la mejor opción elegible (`standard_delivery`, `pickup_point`, `urgent_delivery`, multicourier o **Flota Propia**).
- **Creación de envíos con deduplicación (`createFulfillment`):** invoca `POST /v2/shipments` con `prevent_duplicates: true` y registra tracking/URL en Medusa sin guardar binarios en base64.
- **Cancelación (`cancelFulfillment`):** cancela el envío en Zipnova (`POST /v2/shipments/{id}/cancel`).
- **Autenticación Basic Auth y OAuth2 Bearer:** lista para tiendas únicas y plataformas SaaS/ERP multi-tenant.
- **Cliente reutilizable + Carrier Hub HMAC:** incluye `ZipnovaClient` (cotización, envíos, tracking de flota propia, descarga decodificada de PDF/ZPL con SHA-256) y `verificarFirmaCarrierHub` (HMAC-SHA256 en tiempo constante).

## Instalación

```bash
npm install @ia-erp/medusa-fulfillment-zipnova
```

## Configuración en `medusa-config.ts`

```ts
import { defineConfig, Modules } from "@medusajs/framework/utils"

export default defineConfig({
  modules: [
    {
      resolve: "@medusajs/medusa/fulfillment",
      options: {
        providers: [
          {
            resolve: "@ia-erp/medusa-fulfillment-zipnova/providers/zipnova",
            id: "cl",
            options: {
              country: "CL",
              accountId: Number(process.env.ZIPNOVA_ACCOUNT_ID),
              originId: Number(process.env.ZIPNOVA_ORIGIN_ID),
              apiToken: process.env.ZIPNOVA_API_TOKEN,
              apiSecret: process.env.ZIPNOVA_API_SECRET,
              // O bien OAuth2 multi-tenant:
              // accessToken: process.env.ZIPNOVA_ACCESS_TOKEN,
              source: "ia-erp-medusa",
              weightUnit: "g",
            },
          },
        ],
      },
    },
  ],
})
```

## Desarrollo y pruebas

```bash
npm install
npm run typecheck
npm run build
npm test
```

## Licencia

MIT — IA ERP ([https://ia-erp.cl](https://ia-erp.cl)).
