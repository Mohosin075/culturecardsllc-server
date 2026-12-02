import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { StatusCodes } from 'http-status-codes'
import ApiError from '../../../../errors/ApiError'
import config from '../../../../config'
import { SHIPPING_CARRIER } from '../shipping.constants'
import {
  AddressVerification,
  BuyLabelInput,
  Parcel,
  PurchasedLabel,
  RateQuote,
  ShippingAddress,
  ShippingProvider,
  TrackingStatus,
  TrackingUpdate,
} from '../shipping.interface'

/**
 * Shippo over its REST API (https://docs.goshippo.com). The client chose
 * Shippo over EasyPost; both sit behind the same ShippingProvider, so
 * SHIPPING_PROVIDER=shippo is the only switch.
 *
 * Two Shippo details shape this file:
 * - A refund is made against the purchased label (a "transaction"), not the
 *   shipment, so buyLabel hands back the transaction id as `shipmentId`.
 *   Every caller stores that id and later passes it to refundLabel.
 * - Shippo's label_url is a signed link that expires, so the PDF is saved
 *   under uploads/labels and the app is given that path instead.
 */

const BASE_URL = 'https://api.goshippo.com'

const apiToken = (): string => {
  const token = config.shipping.shippoApiToken
  if (!token) {
    throw new ApiError(
      StatusCodes.SERVICE_UNAVAILABLE,
      'Shipping is not configured yet. Please try again later.',
    )
  }
  return token
}

/** Shippo puts errors in a few shapes; pull out something readable. */
const errorMessage = (json: any, status: number): string => {
  if (typeof json?.detail === 'string') return json.detail
  if (Array.isArray(json?.messages) && json.messages.length) {
    return json.messages.map((m: any) => m.text || m).join(' ')
  }
  if (json && typeof json === 'object') {
    const first = Object.entries(json).find(([, v]) => v)
    if (first) {
      const [field, value] = first
      const text = Array.isArray(value) ? value.join(' ') : JSON.stringify(value)
      return `${field}: ${text}`
    }
  }
  return `Shippo request failed (${status}).`
}

const request = async <T>(
  method: 'GET' | 'POST',
  urlPath: string,
  body?: unknown,
): Promise<T> => {
  const res = await fetch(`${BASE_URL}${urlPath}`, {
    method,
    headers: {
      Authorization: `ShippoToken ${apiToken()}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  })

  const json: any = await res.json().catch(() => ({}))
  if (!res.ok) {
    console.error('[Shippo]', method, urlPath, res.status, json)
    throw new ApiError(
      res.status >= 500 ? StatusCodes.BAD_GATEWAY : StatusCodes.BAD_REQUEST,
      errorMessage(json, res.status),
    )
  }
  return json as T
}

const toShippoAddress = (a: ShippingAddress) => ({
  name: a.name || a.company || 'Customer',
  company: a.company,
  street1: a.street1,
  street2: a.street2,
  city: a.city,
  state: a.state,
  zip: a.zip,
  country: a.country,
  phone: a.phone,
  email: a.email || config.shipping.contactEmail,
})

const fromShippoAddress = (a: any): ShippingAddress => ({
  name: a.name || undefined,
  company: a.company || undefined,
  street1: a.street1,
  street2: a.street2 || undefined,
  city: a.city,
  state: a.state,
  zip: a.zip,
  country: a.country,
  phone: a.phone || undefined,
  email: a.email || undefined,
})

const toShippoParcel = (p: Parcel) => ({
  length: String(p.lengthIn),
  width: String(p.widthIn),
  height: String(p.heightIn),
  distance_unit: 'in',
  weight: String(p.weightOz),
  mass_unit: 'oz',
})

/**
 * The app and the stored orders use EasyPost's USPS service names
 * (lib/data/services/shipping_service.dart), so Shippo's tokens are mapped
 * onto them. Anything else keeps Shippo's own name.
 */
const SERVICE_NAMES: Record<string, string> = {
  usps_ground_advantage: 'GroundAdvantage',
  usps_priority: 'Priority',
  usps_priority_express: 'Express',
}

const serviceOf = (rate: any): string => {
  const token = rate?.servicelevel?.token || ''
  return SERVICE_NAMES[token] || rate?.servicelevel?.name || token
}

const toRate = (r: any, shipmentId: string) => ({
  id: r.object_id,
  shipmentId,
  carrier: r.provider,
  service: serviceOf(r),
  amount: Number(r.amount),
  currency: r.currency || 'USD',
  deliveryDays: r.estimated_days ?? null,
})

const toTrackingStatus = (s: any): TrackingStatus => {
  switch (s?.status) {
    case 'PRE_TRANSIT':
      return 'pre_transit'
    case 'TRANSIT':
      return s?.substatus?.code === 'out_for_delivery'
        ? 'out_for_delivery'
        : 'in_transit'
    case 'DELIVERED':
      return 'delivered'
    case 'RETURNED':
      return 'return_to_sender'
    case 'FAILURE':
      return 'failure'
    default:
      return 'unknown'
  }
}

/** Saves the label PDF, since Shippo's own link stops working later. */
const saveLabel = async (labelUrl: string, trackingCode: string): Promise<string> => {
  const res = await fetch(labelUrl)
  if (!res.ok) {
    console.error('[Shippo] label download failed', res.status)
    // The label is bought either way; Shippo's link still works for now.
    return labelUrl
  }
  const dir = path.join(process.cwd(), 'uploads', 'labels')
  fs.mkdirSync(dir, { recursive: true })
  const safeCode = String(trackingCode).replace(/[^A-Za-z0-9_-]/g, '')
  const fileName = `label-${safeCode || crypto.randomBytes(6).toString('hex')}.pdf`
  fs.writeFileSync(path.join(dir, fileName), Buffer.from(await res.arrayBuffer()))
  return `/uploads/labels/${fileName}`
}

const firstHeader = (v: string | string[] | undefined) =>
  Array.isArray(v) ? v[0] : v

const sameText = (a: string, b: string) => {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && crypto.timingSafeEqual(x, y)
}

/**
 * Shippo signs webhooks only once they turn HMAC on for the account (asked
 * of their support). The header is `Shippo-Auth-Signature: t=<unix>,v1=<hex>`
 * and the hex is HMAC-SHA256 of `${t}.${rawBody}` keyed with that secret.
 */
const hmacIsValid = (rawBody: Buffer, header: string | undefined, secret: string) => {
  if (!header) return false
  const parts = Object.fromEntries(
    header.split(',').map(p => p.trim().split('=') as [string, string]),
  )
  if (!parts.t || !parts.v1) return false
  const ageSeconds = Math.abs(Date.now() / 1000 - Number(parts.t))
  if (!Number.isFinite(ageSeconds) || ageSeconds > 5 * 60) return false
  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${parts.t}.${rawBody.toString('utf8')}`)
    .digest('hex')
  return sameText(expected, parts.v1)
}

export const shippoShippingProvider: ShippingProvider = {
  name: 'shippo',

  async verifyAddress(address): Promise<AddressVerification> {
    const result = await request<any>('POST', '/addresses/', {
      ...toShippoAddress(address),
      validate: true,
    })
    const validation = result?.validation_results
    if (validation?.is_valid) {
      return { valid: true, address: fromShippoAddress(result), errors: [] }
    }
    const errors = (validation?.messages || [])
      .map((m: any) => m.text)
      .filter(Boolean)
    return {
      valid: false,
      errors: errors.length ? errors : ['This address could not be verified.'],
    }
  },

  async getRates(from, to, parcel): Promise<RateQuote> {
    const shipment = await request<any>('POST', '/shipments/', {
      address_from: toShippoAddress(from),
      address_to: toShippoAddress(to),
      parcels: [toShippoParcel(parcel)],
      async: false,
    })

    const rates = (shipment.rates || [])
      .filter((r: any) => r.provider === SHIPPING_CARRIER)
      .map((r: any) => toRate(r, shipment.object_id))

    if (!rates.length) {
      const messages = (shipment.messages || [])
        .map((m: any) => m.text)
        .filter(Boolean)
        .join(' ')
      throw new ApiError(
        StatusCodes.BAD_REQUEST,
        messages || 'USPS returned no rates for this package.',
      )
    }

    return { shipmentId: shipment.object_id, rates }
  },

  async buyLabel(input: BuyLabelInput): Promise<PurchasedLabel> {
    // The transaction does not say what it cost, so read the rate first.
    const rate = await request<any>('GET', `/rates/${input.rateId}`)

    const transaction = await request<any>('POST', '/transactions/', {
      rate: input.rateId,
      label_file_type: 'PDF_4x6',
      async: false,
    })

    if (transaction.status !== 'SUCCESS') {
      const messages = (transaction.messages || [])
        .map((m: any) => m.text)
        .filter(Boolean)
        .join(' ')
      console.error('[Shippo] label purchase failed', transaction.status, transaction.messages)
      throw new ApiError(
        StatusCodes.BAD_REQUEST,
        messages || 'The carrier did not issue a label. Please try again.',
      )
    }

    return {
      // Refunds go against the transaction, so that is the id we keep.
      shipmentId: transaction.object_id,
      rateId: input.rateId,
      carrier: rate.provider || SHIPPING_CARRIER,
      service: serviceOf(rate),
      trackingCode: transaction.tracking_number,
      labelUrl: await saveLabel(transaction.label_url, transaction.tracking_number),
      cost: Number(rate.amount ?? 0),
    }
  },

  async refundLabel(transactionId: string): Promise<void> {
    const refund = await request<any>('POST', '/refunds/', {
      transaction: transactionId,
      async: false,
    })
    if (refund.status === 'ERROR') {
      throw new ApiError(
        StatusCodes.BAD_REQUEST,
        'Shippo could not void this label.',
      )
    }
  },

  parseTrackingWebhook(rawBody, headers, query): TrackingUpdate | null {
    const token = config.shipping.shippoWebhookToken
    const secret = config.shipping.shippoWebhookSecret
    if (!token && !secret) {
      throw new ApiError(
        StatusCodes.SERVICE_UNAVAILABLE,
        'Shippo webhook token is not configured.',
      )
    }
    // The token rides in the webhook URL (?token=…), set when the webhook is
    // created in Shippo. HMAC is checked as well once Shippo turns it on.
    if (token && !sameText(String(firstHeader(query?.token as any) || ''), token)) {
      throw new ApiError(StatusCodes.UNAUTHORIZED, 'Invalid webhook token.')
    }
    if (secret && !hmacIsValid(rawBody, firstHeader(headers['shippo-auth-signature']), secret)) {
      throw new ApiError(StatusCodes.UNAUTHORIZED, 'Invalid webhook signature.')
    }

    const event = JSON.parse(rawBody.toString('utf8'))
    if (event?.event !== 'track_updated') return null

    const data = event.data || {}
    if (!data.tracking_number) return null
    return {
      trackingCode: data.tracking_number,
      status: toTrackingStatus(data.tracking_status),
      estimatedDelivery: data.eta ? new Date(data.eta) : undefined,
      events: (data.tracking_history || []).map((h: any) => ({
        status: toTrackingStatus(h),
        message: h.status_details || h.status,
        location:
          [h.location?.city, h.location?.state].filter(Boolean).join(', ') ||
          undefined,
        datetime: new Date(h.status_date || h.object_created),
      })),
    }
  },
}
