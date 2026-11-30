import config from '../../../../config'
import { ShippingProvider } from '../shipping.interface'
import { easypostShippingProvider } from './easypost.provider'
import { mockShippingProvider } from './mock.provider'
import { shippoShippingProvider } from './shippo.provider'

/** SHIPPING_PROVIDER (mock | easypost | shippo) switches every caller over at once. */
export const getShippingProvider = (): ShippingProvider => {
  switch (config.shipping.provider) {
    case 'shippo':
      return shippoShippingProvider
    case 'easypost':
      return easypostShippingProvider
    default:
      return mockShippingProvider
  }
}
