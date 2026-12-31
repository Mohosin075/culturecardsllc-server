import { randomUUID } from 'crypto'
import { StatusCodes } from 'http-status-codes'
import Stripe from 'stripe'
import config from '../../../config'
import stripe from '../../../config/stripe'
import ApiError from '../../../errors/ApiError'
import { User } from '../user/user.model'
import {
  MarketplaceCharge,
  buyNowShipping,
  calculateSaleFee,
  findPayableConnectedAccount,
  getFeeSettings,
  pickSavedCard,
} from './marketplaceCharge'
import { platformCustomerFor } from './platformCustomer'
import { estimateStripeFeeCents, splitSale, toCents } from './saleSplit'

/**
 * Sales charged by AREIS itself ("separate charges and transfers").
 *
 * The buyer pays AREIS, so receipts, statements and refunds name AREIS. The
 * seller's part stays on the AREIS balance until sellerPayout.service sends it.
 *
 * What the money is for is written on the PaymentIntent when it is made, and
 * the order is later built from that, never from what the app claims.
 */

const SEPARATE = 'separate_transfers'
const EPHEMERAL_KEY_API_VERSION = '2023-10-16'

/** Are new sales charged by AREIS? Old ones keep the way they were charged. */
export const usesPlatformCharge = (): boolean =>
  config.stripe.chargeModel === SEPARATE

export const isPlatformSale = (
  intent?: { metadata?: Record<string, string> | null } | null,
): boolean => intent?.metadata?.areisChargeModel === SEPARATE

/**
 * Splits a Buy Now total into item, shipping and tax. Current apps send the
 * shipping and tax; for older ones they are worked out from the total.
 */
export const resolveSaleAmounts = (input: {
  totalAmount: number
  itemSubtotal: number
  shipping?: unknown
  tax?: unknown
}): { shipping: number; tax: number } => {
  const { totalAmount, itemSubtotal } = input
  if (input.shipping === undefined && input.tax === undefined) {
    const shipping = buyNowShipping(totalAmount, itemSubtotal)
    const taxCents = toCents(totalAmount) - toCents(itemSubtotal) - toCents(shipping)
    return { shipping, tax: Math.max(0, taxCents) / 100 }
  }
  const shipping = Number(input.shipping ?? 0)
  const tax = Number(input.tax ?? 0)
  const valid = [shipping, tax].every(n => Number.isFinite(n) && n >= 0)
  if (
    !valid ||
    toCents(itemSubtotal) + toCents(shipping) + toCents(tax) !== toCents(totalAmount)
  ) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'The price, shipping and tax do not add up to the total. Refresh the page and try again.',
    )
  }
  return { shipping: toCents(shipping) / 100, tax: toCents(tax) / 100 }
}

type SaleParams = {
  buyerId: string
  sellerId: string
  itemSubtotal: number
  shipping: number
  tax: number
  metadata?: Record<string, string>
  /** Same value on a retry with the same idempotency key. */
  transferGroup?: string
}

/** The parts of a PaymentIntent every AREIS-charged sale shares. */
export const platformSaleData = async (params: SaleParams) => {
  const fees = await getFeeSettings()
  const itemCents = toCents(params.itemSubtotal)
  const shippingCents = toCents(params.shipping)
  const taxCents = toCents(params.tax)
  const saleFeeAmount = Math.min(calculateSaleFee(params.itemSubtotal, fees), itemCents)
  return {
    amount: itemCents + shippingCents + taxCents,
    saleFeeAmount,
    intentData: {
      // Cards only accept the suffix; the "AREIS" before it is the account's
      // own statement name, set in the Stripe Dashboard.
      statement_descriptor_suffix: config.stripe.statementSuffix,
      transfer_group: params.transferGroup || `areis_${randomUUID()}`,
      metadata: {
        ...params.metadata,
        // Last, so the request's own metadata cannot change them.
        areisChargeModel: SEPARATE,
        areisBuyerId: params.buyerId,
        areisSellerId: params.sellerId,
        areisItemCents: String(itemCents),
        areisShippingCents: String(shippingCents),
        areisTaxCents: String(taxCents),
        areisSaleFeeCents: String(saleFeeAmount),
      } as Record<string, string>,
    },
  }
}

export type SaleIntent = {
  clientSecret: string
  ephemeralKey: string
  customer: string
  paymentIntentId: string
  /** Only on direct charges: the account the payment form must point at. */
  stripeAccountId?: string
  saleFeeAmount: number
  chargeModel: 'direct' | 'separate_transfers'
}

/** The payment for a Buy Now, on whichever account STRIPE_CHARGE_MODEL says. */
export const createSaleIntent = async (
  params: SaleParams & { currency?: string },
): Promise<SaleIntent> => {
  if (!usesPlatformCharge()) {
    const charge = await MarketplaceCharge.createDirectChargeIntent({
      buyerId: params.buyerId,
      sellerId: params.sellerId,
      totalAmount:
        (toCents(params.itemSubtotal) + toCents(params.shipping) + toCents(params.tax)) / 100,
      itemSubtotal: params.itemSubtotal,
      shippingHeld: params.shipping,
      currency: params.currency,
      metadata: params.metadata,
    })
    return { ...charge, chargeModel: 'direct' }
  }

  const customer = await platformCustomerFor(params.buyerId)
  const sale = await platformSaleData(params)
  const ephemeralKey = await stripe.ephemeralKeys.create(
    { customer },
    { apiVersion: EPHEMERAL_KEY_API_VERSION },
  )
  const intent = await stripe.paymentIntents.create({
    amount: sale.amount,
    currency: 'usd',
    customer,
    description: 'AREIS marketplace purchase',
    ...sale.intentData,
  })
  return {
    clientSecret: intent.client_secret as string,
    ephemeralKey: ephemeralKey.secret as string,
    customer,
    paymentIntentId: intent.id,
    saleFeeAmount: sale.saleFeeAmount,
    chargeModel: SEPARATE,
  }
}

/**
 * Charges a saved card without the buyer present. Null when there is no usable
 * card or seller account, so the caller can ask the buyer to pay instead.
 */
export const chargeSavedCard = async (
  params: SaleParams & { paymentMethodId?: string; idempotencyKey?: string },
): Promise<{
  paymentIntentId: string
  stripeAccountId?: string
  saleFeeAmount: number
  chargeModel: 'direct' | 'separate_transfers'
  /** The succeeded payment, on AREIS-charged sales. */
  intent?: Stripe.PaymentIntent
} | null> => {
  if (!usesPlatformCharge()) {
    const charge = await MarketplaceCharge.chargeSavedCardDirect({
      buyerId: params.buyerId,
      sellerId: params.sellerId,
      totalAmount:
        (toCents(params.itemSubtotal) + toCents(params.shipping) + toCents(params.tax)) / 100,
      itemSubtotal: params.itemSubtotal,
      shippingHeld: params.shipping,
      paymentMethodId: params.paymentMethodId,
      idempotencyKey: params.idempotencyKey,
      metadata: params.metadata,
    })
    return charge && { ...charge, chargeModel: 'direct' }
  }

  const buyer = await User.findById(params.buyerId).select('stripeCustomerId')
  if (!buyer?.stripeCustomerId) return null
  // Still required: without it the seller could never be sent their part.
  if (!(await findPayableConnectedAccount(params.sellerId))) return null
  const card = await pickSavedCard(buyer.stripeCustomerId, params.paymentMethodId)
  if (!card) return null

  const sale = await platformSaleData(params)
  const intent = await stripe.paymentIntents.create(
    {
      amount: sale.amount,
      currency: 'usd',
      customer: buyer.stripeCustomerId,
      payment_method: card,
      off_session: true,
      confirm: true,
      description: 'AREIS marketplace purchase',
      ...sale.intentData,
    },
    params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : undefined,
  )
  if (intent.status !== 'succeeded') return null
  return {
    paymentIntentId: intent.id,
    saleFeeAmount: sale.saleFeeAmount,
    chargeModel: SEPARATE,
    intent,
  }
}

/**
 * Stripe's fee on a charge: the real one when Stripe has it, else an estimate
 * at the admin's configured rate.
 */
export const stripeFeeForCharge = async (
  chargeId: string | undefined,
  totalCents: number,
): Promise<{ feeCents: number; estimated: boolean; refundedCents: number }> => {
  let refundedCents = 0
  if (chargeId) {
    try {
      const charge = await stripe.charges.retrieve(chargeId, {
        expand: ['balance_transaction'],
      })
      refundedCents = charge.amount_refunded || 0
      const entry = charge.balance_transaction
      if (entry && typeof entry !== 'string') {
        return { feeCents: entry.fee, estimated: false, refundedCents }
      }
    } catch (error: any) {
      console.error(`[PlatformCharge] No fee yet for ${chargeId}:`, error?.message)
    }
  }
  const fees = await getFeeSettings()
  return {
    feeCents: estimateStripeFeeCents(totalCents, fees),
    estimated: true,
    refundedCents,
  }
}

/** The order fields for a paid AREIS-charged sale, read from its payment. */
export const orderMoneyFromIntent = async (intent: Stripe.PaymentIntent) => {
  const meta = intent.metadata || {}
  const cents = (key: string) => Math.max(0, Math.round(Number(meta[key]) || 0))
  const chargeId =
    typeof intent.latest_charge === 'string'
      ? intent.latest_charge
      : intent.latest_charge?.id
  const totalCents = intent.amount_received || intent.amount
  const itemCents = cents('areisItemCents')
  const shippingCents = cents('areisShippingCents')
  const taxCents = cents('areisTaxCents')
  if (itemCents + shippingCents + taxCents !== totalCents) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `Payment ${intent.id} does not match the sale it was made for.`,
    )
  }

  const fee = await stripeFeeForCharge(chargeId, totalCents)
  if (fee.refundedCents > 0) {
    throw new ApiError(StatusCodes.CONFLICT, 'This payment has already been refunded.')
  }
  const split = splitSale({
    itemCents,
    shippingCents,
    taxCents,
    platformFeeCents: cents('areisSaleFeeCents'),
    stripeFeeCents: fee.feeCents,
  })
  return {
    order: {
      chargeModel: SEPARATE as 'separate_transfers',
      stripeAccountId: undefined,
      stripeChargeId: chargeId,
      stripeFeeAmount: split.stripeFeeCents / 100,
      stripeFeeEstimated: fee.estimated,
      sellerNetAmount: split.sellerNetCents / 100,
      transferStatus: 'held' as const,
    },
    amountDetails: {
      itemSubtotal: split.itemCents / 100,
      shipping: split.shippingCents / 100,
      taxes: split.taxCents / 100,
      totalPaid: split.totalCents / 100,
      platformFee: split.platformFeeCents / 100,
      shippingHeld: split.shippingCents / 100,
    },
  }
}

/** Stops a payment made for one sale from being used for another. */
export const assertPaymentIsFor = (
  intent: Stripe.PaymentIntent,
  sale: { buyerId: string; sellerId: string; productId: string },
): void => {
  const meta = intent.metadata || {}
  if (
    meta.areisBuyerId !== sale.buyerId ||
    meta.areisSellerId !== sale.sellerId ||
    meta.productId !== sale.productId
  ) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'This payment was made for a different purchase.')
  }
}
