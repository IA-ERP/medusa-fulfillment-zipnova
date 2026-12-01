import { ModuleProvider, Modules } from "@medusajs/framework/utils"
import ZipnovaFulfillmentProviderService from "./service"

export default ModuleProvider(Modules.FULFILLMENT, {
  services: [ZipnovaFulfillmentProviderService],
})
