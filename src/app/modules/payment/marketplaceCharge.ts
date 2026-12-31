import Stripe from 'stripe'
import { StatusCodes } from 'http-status-codes'
import stripe from '../../../config/stripe'
import ApiError from '../../../errors/ApiError'
import { SystemSettings } from '../dashboard/settings.model'
import { SellerApplication } from '../seller/seller.model'
import { User } from '../user/user.model'

/**
 * Marketplace money movement.
 *
 * This file holds the `direct` way of charging (STRIPE_CHARGE_MODEL). The other
 * way, where AREIS charges and pays the seller later, is in platformCharge.ts.
 *
 * Every sale here is a **direct charge** on the seller's connected account. That is
 * what the client's spec requires: Stripe's processing fee comes out of the
 * seller's proceeds rather than AREIS's, and dispute liability sits with the
 * seller. AREIS takes its cut through `application_fee_amount`, which Stripe
 * moves to the platform automatically — no manual transfer, no payout job.
 *
 * Trade fees are different: nobody is selling anything, AREIS is just
 * collecting its own fee, so those stay as ordinary platform charges.
 */

const EPHEMERAL_KEY_API_VERSION = '2023-10-16'

export type FeeSettings = {
  saleFeePercent: number
  tradeFeePercentPerSide: number
  stripePercent: number
  stripeFlatFee: number
}

const DEFAULT_FEES: FeeSettings = {
  saleFeePercent: 6.5,
  tradeFeePercentPerSide: 4,
  stripePercent: 2.9,
  stripeFlatFee: 0.3,
}

const toCents = (dollars: number): number => Math.round(dollars * 100)

/** Fee rates are admin-editable; fall back to the spec's numbers. */
export const getFeeSettings = async (): Promise<FeeSettings> => {
  try {
    const settings = await SystemSettings.findOne().lean()
    const fees = (settings as any)?.marketplaceFees
    if (!fees) return DEFAULT_FEES
    return {
      saleFeePercent: fees.saleFeePercent ?? DEFAULT_FEES.saleFeePercent,
      tradeFeePercentPerSide:
        fees.tradeFeePercentPerSide ?? DEFAULT_FEES.tradeFeePercentPerSide,
      stripePercent: fees.stripePercent ?? DEFAULT_FEES.stripePercent,
      stripeFlatFee: fees.stripeFlatFee ?? DEFAULT_FEES.stripeFlatFee,
    }
  } catch {
    return DEFAULT_FEES
  }
}

/**
 * AREIS's cut of a sale, in cents.
 *
 * The fee is taken on the item price only. Shipping and tax are passed through
 * to the seller untouched — charging a marketplace fee on postage would make
 * the seller's take depend on the parcel's weight.
 */
export const calculateSaleFee = (
  itemSubtotal: number,
  fees: FeeSettings,
): number => toCents(itemSubtotal * (fees.saleFeePercent / 100))

/**
 * What a user must be charged so that AREIS nets `netWanted` after Stripe
 * takes its percentage and flat fee.
 *
 *   charge = (netWanted + flat) / (1 - percent)
 *
 * Rounded up, so a rounding cent never comes out of the platform's fee. On the
 * spec's $100 trade this gives $4.43 for a $4.00 net; the client's worked
 * example says $4.42, which nets $3.99.
 */
export const grossUpForStripe = (
  netWanted: number,
  fees: FeeSettings,
): number => {
  const rate = fees.stripePercent / 100
  if (rate >= 1) return toCents(netWanted)
  const gross = (netWanted + fees.stripeFlatFee) / (1 - rate)
  return Math.ceil(gross * 100)
}

/** Each side's trade fee, in cents, already grossed up for Stripe. */
export const calculateTradeFeeCharge = (
  itemValue: number,
  fees: FeeSettings,
): { netFee: number; chargeCents: number } => {
  const netFee = Number(
    (itemValue * (fees.tradeFeePercentPerSide / 100)).toFixed(2),
  )
  return { netFee, chargeCents: grossUpForStripe(netFee, fees) }
}

/**
 * The connected account a seller's money must land in.
 *
 * Throws rather than silently falling back to a platform charge: taking money
 * for a seller who cannot be paid out would leave funds stranded on the
 * platform, which is the problem Connect is here to solve.
 */
export const requireConnectedAccount = async (
  sellerId: string,
): Promise<string> => {
  const application = await SellerApplication.findOne({ userId: sellerId })

  if (!application?.stripe?.accountId) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'This seller has not connected a Stripe account yet, so their items cannot be purchased.',
    )
  }

  if (!application.stripe.chargesEnabled) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'This seller cannot accept payments yet — their Stripe verification is incomplete.',
    )
  }

  return application.stripe.accountId
}

/**
 * A direct charge needs a Customer that lives on the *connected* account; the
 * platform's Customer objects are not visible there. One is created per
 * (buyer, connected account) pair and remembered on the user.
 */
export const getOrCreateConnectedCustomer = async (
  userId: string,
  connectedAccountId: string,
): Promise<string> => {
  const user = await User.findById(userId)
  if (!user) throw new ApiError(StatusCodes.NOT_FOUND, 'User not found')

  const existing = (user as any).stripeConnectedCustomerIds?.get?.(
    connectedAccountId,
  )
  if (existing) {
    try {
      const customer = await stripe.customers.retrieve(existing, {
        stripeAccount: connectedAccountId,
      })
      if (!(customer as any).deleted) return existing
    } catch {
      // Fall through and make a new one.
    }
  }

  const customer = await stripe.customers.create(
    {
      email: user.email,
      name: user.fullName || user.name || undefined,
      metadata: { areisUserId: user._id.toString() },
    },
    { stripeAccount: connectedAccountId },
  )

  if (!(user as any).stripeConnectedCustomerIds) {
    ;(user as any).stripeConnectedCustomerIds = new Map<string, string>()
  }
  ;(user as any).stripeConnectedCustomerIds.set(connectedAccountId, customer.id)
  await user.save()

  return customer.id
}

export type DirectChargeResult = {
  clientSecret: string
  ephemeralKey: string
  customer: string
  paymentIntentId: string
  /** The mobile Stripe SDK must be pointed at this account. */
  stripeAccountId: string
  applicationFeeAmount: number
  /** AREIS's own cut in cents: the application fee without the shipping. */
  saleFeeAmount: number
}

/**
 * Sales tax the app and web add to a Buy Now purchase (5% of the item price).
 * It belongs to the seller, so it is not part of the shipping AREIS holds.
 */
const BUY_NOW_TAX_RATE = 0.05

/**
 * The shipping part of a Buy Now total, in dollars. The app and web send only
 * the total: item + shipping + tax.
 */
export const buyNowShipping = (totalAmount: number, itemSubtotal: number): number => {
  const tax = Math.round(itemSubtotal * BUY_NOW_TAX_RATE * 100) / 100
  return Math.max(0, Math.round((totalAmount - itemSubtotal - tax) * 100) / 100)
}

/**
 * What a sale's Stripe charge says about the money: AREIS's own cut and the
 * shipping it holds for the label, in dollars.
 */
export const chargeSplit = (intent: {
  application_fee_amount?: number | null
  metadata?: Record<string, string> | null
}): { platformFee: number; shippingHeld: number } => {
  const feeCents = intent.application_fee_amount || 0
  const heldCents = Math.min(
    feeCents,
    Math.max(0, Math.round(Number(intent.metadata?.areisShippingHeldCents) || 0)),
  )
  return { platformFee: (feeCents - heldCents) / 100, shippingHeld: heldCents / 100 }
}

/**
 * Create a direct-charge PaymentIntent on the seller's connected account,
 * with AREIS's cut as the application fee.
 */
export const createDirectChargeIntent = async (params: {
  buyerId: string
  sellerId: string
  /** Total the buyer pays, in dollars (item + shipping + tax). */
  totalAmount: number
  /** Item price only — the marketplace fee is calculated on this. */
  itemSubtotal: number
  /** Dollars of `totalAmount` that AREIS keeps to buy the shipping label with. */
  shippingHeld?: number
  currency?: string
  metadata?: Record<string, string>
}): Promise<DirectChargeResult> => {
  const fees = await getFeeSettings()
  const connectedAccountId = await requireConnectedAccount(params.sellerId)
  const customerId = await getOrCreateConnectedCustomer(
    params.buyerId,
    connectedAccountId,
  )

  const amountCents = toCents(params.totalAmount)
  // Never let the fee exceed the charge (possible if an admin sets a silly
  // rate, or on a $0 giveaway order).
  const heldCents = Math.min(toCents(params.shippingHeld || 0), amountCents)
  const saleFeeAmount = Math.min(
    calculateSaleFee(params.itemSubtotal, fees),
    amountCents - heldCents,
  )
  const applicationFeeAmount = saleFeeAmount + heldCents

  const ephemeralKey = await stripe.ephemeralKeys.create(
    { customer: customerId },
    {
      apiVersion: EPHEMERAL_KEY_API_VERSION,
      stripeAccount: connectedAccountId,
    },
  )

  const paymentIntent = await stripe.paymentIntents.create(
    {
      amount: amountCents,
      currency: params.currency || 'usd',
      customer: customerId,
      application_fee_amount: applicationFeeAmount,
      metadata: {
        areisBuyerId: params.buyerId,
        areisSellerId: params.sellerId,
        areisPlatformFeeCents: String(applicationFeeAmount),
        ...params.metadata,
        // Last, so the request's own metadata cannot change it.
        areisShippingHeldCents: String(heldCents),
      },
    },
    { stripeAccount: connectedAccountId },
  )

  return {
    clientSecret: paymentIntent.client_secret as string,
    ephemeralKey: ephemeralKey.secret as string,
    customer: customerId,
    paymentIntentId: paymentIntent.id,
    stripeAccountId: connectedAccountId,
    applicationFeeAmount,
    saleFeeAmount,
  }
}

/**
 * Copy a card saved on the platform to a connected account, so an auction
 * winner can be charged off-session by a direct charge. Stripe requires this:
 * a platform payment method is not usable on a connected account as-is.
 */
export const clonePaymentMethodToConnectedAccount = async (params: {
  platformCustomerId: string
  paymentMethodId: string
  connectedAccountId: string
  connectedCustomerId: string
}): Promise<string> => {
  const cloned = await stripe.paymentMethods.create(
    {
      customer: params.platformCustomerId,
      payment_method: params.paymentMethodId,
    } as Stripe.PaymentMethodCreateParams,
    { stripeAccount: params.connectedAccountId },
  )

  await stripe.paymentMethods.attach(
    cloned.id,
    { customer: params.connectedCustomerId },
    { stripeAccount: params.connectedAccountId },
  )

  return cloned.id
}

/**
 * The card to charge: the one the buyer picked (it must be theirs), else their
 * default card, else the first one saved.
 */
export const pickSavedCard = async (
  customerId: string,
  paymentMethodId?: string,
): Promise<string | undefined> => {
  if (paymentMethodId) {
    const picked = await stripe.paymentMethods.retrieve(paymentMethodId).catch(() => null)
    const owner = typeof picked?.customer === 'string' ? picked.customer : picked?.customer?.id
    if (!picked || owner !== customerId) {
      throw new ApiError(StatusCodes.BAD_REQUEST, 'That card is not saved on your account.')
    }
    return picked.id
  }
  const customer = await stripe.customers.retrieve(customerId)
  const preferred = (customer as Stripe.Customer)?.invoice_settings?.default_payment_method
  const preferredId = typeof preferred === 'string' ? preferred : preferred?.id
  if (preferredId) return preferredId
  const methods = await stripe.paymentMethods.list({
    customer: customerId,
    type: 'card',
    limit: 1,
  })
  return methods.data[0]?.id
}

/**
 * Off-session direct charge, used when an auction ends and the winner has a
 * saved card. Returns null when there is no usable card, so the caller can
 * fall back to asking the winner to pay.
 */
export const chargeSavedCardDirect = async (params: {
  buyerId: string
  sellerId: string
  totalAmount: number
  itemSubtotal: number
  /** Dollars of `totalAmount` that AREIS keeps to buy the shipping label with. */
  shippingHeld?: number
  /** A card the buyer picked. Without one, their default card is used. */
  paymentMethodId?: string
  /** Stops a retried request from charging twice. */
  idempotencyKey?: string
  metadata?: Record<string, string>
}): Promise<{
  paymentIntentId: string
  stripeAccountId: string
  applicationFeeAmount: number
  /** AREIS's own cut in cents: the application fee without the shipping. */
  saleFeeAmount: number
} | null> => {
  const buyer = await User.findById(params.buyerId).select('stripeCustomerId')
  if (!buyer?.stripeCustomerId) return null

  const fees = await getFeeSettings()
  // Not onboarded yet → no direct charge. The caller falls back to a normal
  // checkout session rather than failing the auction.
  const connectedAccountId = await findPayableConnectedAccount(params.sellerId)
  if (!connectedAccountId) return null

  const savedCardId = await pickSavedCard(buyer.stripeCustomerId, params.paymentMethodId)
  if (!savedCardId) return null

  const connectedCustomerId = await getOrCreateConnectedCustomer(
    params.buyerId,
    connectedAccountId,
  )
  const clonedPaymentMethodId = await clonePaymentMethodToConnectedAccount({
    platformCustomerId: buyer.stripeCustomerId,
    paymentMethodId: savedCardId,
    connectedAccountId,
    connectedCustomerId,
  })

  const amountCents = toCents(params.totalAmount)
  const heldCents = toCents(params.shippingHeld || 0)
  const saleFeeAmount = Math.min(
    calculateSaleFee(params.itemSubtotal, fees),
    amountCents - heldCents,
  )
  const applicationFeeAmount = saleFeeAmount + heldCents

  const intent = await stripe.paymentIntents.create(
    {
      amount: amountCents,
      currency: 'usd',
      customer: connectedCustomerId,
      payment_method: clonedPaymentMethodId,
      off_session: true,
      confirm: true,
      application_fee_amount: applicationFeeAmount,
      metadata: {
        areisBuyerId: params.buyerId,
        areisSellerId: params.sellerId,
        areisPlatformFeeCents: String(applicationFeeAmount),
        ...params.metadata,
        // Last, so the request's own metadata cannot change it.
        areisShippingHeldCents: String(heldCents),
      },
    },
    {
      stripeAccount: connectedAccountId,
      ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
    },
  )

  if (intent.status !== 'succeeded') return null

  return {
    paymentIntentId: intent.id,
    stripeAccountId: connectedAccountId,
    applicationFeeAmount,
    saleFeeAmount,
  }
}

/**
 * The connected account a seller's charges live on, or null when they have
 * none. Unlike `requireConnectedAccount` this never throws — it is used on
 * read paths (looking a charge up, refunding it) where the account may
 * legitimately be absent on older, platform-side payments.
 */
export const findSellerAccountId = async (
  sellerId?: string,
): Promise<string | null> => {
  if (!sellerId) return null
  const application = await SellerApplication.findOne({ userId: sellerId })
  return application?.stripe?.accountId || null
}

/**
 * The seller's account only if Stripe will actually let it take money.
 *
 * Returns null if the seller has not completed Connect setup or Stripe has
 * restricted charges or payouts.
 */
export const findPayableConnectedAccount = async (
  sellerId?: string,
): Promise<string | null> => {
  if (!sellerId) return null
  const application = await SellerApplication.findOne({ userId: sellerId })
  if (application?.status !== 'approved' || !application.stripe?.accountId) return null
  if (!application.stripe.chargesEnabled || !application.stripe.payoutsEnabled) return null
  return application.stripe.accountId
}

/**
 * Retrieve a PaymentIntent without knowing which account it lives on.
 *
 * Marketplace charges sit on the seller's connected account, while tips,
 * subscriptions and pre-Connect orders sit on the platform. Callers that only
 * have an id need both looked up.
 */
export const retrievePaymentIntentAnywhere = async (
  paymentIntentId: string,
  sellerId?: string,
): Promise<{
  intent: Stripe.PaymentIntent
  stripeAccountId: string | null
} | null> => {
  const connectedAccountId = await findSellerAccountId(sellerId)

  if (connectedAccountId) {
    try {
      const intent = await stripe.paymentIntents.retrieve(paymentIntentId, {
        stripeAccount: connectedAccountId,
      })
      return { intent, stripeAccountId: connectedAccountId }
    } catch {
      // Not on the seller's account — fall through to the platform.
    }
  }

  try {
    const intent = await stripe.paymentIntents.retrieve(paymentIntentId)
    return { intent, stripeAccountId: null }
  } catch {
    return null
  }
}

/**
 * The account a charge actually lives on, for refunding it.
 *
 * Use the account recorded when the charge was made. Without one (orders from
 * before Connect), do NOT assume the seller's current account: a charge taken
 * on the platform before the seller onboarded is still on the platform. Ask
 * Stripe instead — seller account first, then the platform.
 *
 * Returns null for a platform charge; throws if Stripe has no such intent.
 */
export const findChargeAccount = async (params: {
  paymentIntentId: string
  recordedAccountId?: string | null
  sellerId?: string
}): Promise<string | null> => {
  if (params.recordedAccountId) return params.recordedAccountId

  const located = await retrievePaymentIntentAnywhere(
    params.paymentIntentId,
    params.sellerId,
  )
  if (!located) {
    throw new Error(
      `PaymentIntent ${params.paymentIntentId} was not found on the seller's account or the platform`,
    )
  }
  return located.stripeAccountId
}

/**
 * Refund a marketplace payment on whichever account it was charged on.
 *
 * On a connected-account charge the money comes out of the seller's balance,
 * which is what the client's spec asks for. `refund_application_fee` also
 * hands AREIS's cut back, so a refunded sale earns the platform nothing —
 * pass false to keep the fee on a partial or fault-based refund.
 */
export const refundMarketplacePayment = async (params: {
  paymentIntentId: string
  /** Null for a platform charge. */
  stripeAccountId?: string | null
  /** Dollars. Omit to refund the full charge. */
  amount?: number
  reason?: Stripe.RefundCreateParams.Reason
  refundApplicationFee?: boolean
  /** Stops a retried refund from paying the buyer twice. */
  idempotencyKey?: string
}): Promise<Stripe.Refund> => {
  const body: Stripe.RefundCreateParams = {
    payment_intent: params.paymentIntentId,
    ...(params.amount !== undefined && { amount: toCents(params.amount) }),
    ...(params.reason && { reason: params.reason }),
  }

  if (params.stripeAccountId) {
    body.refund_application_fee = params.refundApplicationFee !== false
    return stripe.refunds.create(body, {
      stripeAccount: params.stripeAccountId,
      ...(params.idempotencyKey && { idempotencyKey: params.idempotencyKey }),
    })
  }

  return stripe.refunds.create(
    body,
    params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : undefined,
  )
}

export const MarketplaceCharge = {
  findSellerAccountId,
  findPayableConnectedAccount,
  retrievePaymentIntentAnywhere,
  findChargeAccount,
  refundMarketplacePayment,
  buyNowShipping,
  chargeSplit,
  getFeeSettings,
  calculateSaleFee,
  grossUpForStripe,
  calculateTradeFeeCharge,
  requireConnectedAccount,
  getOrCreateConnectedCustomer,
  createDirectChargeIntent,
  chargeSavedCardDirect,
  clonePaymentMethodToConnectedAccount,
}
