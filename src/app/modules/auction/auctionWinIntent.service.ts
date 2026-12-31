import { StatusCodes } from 'http-status-codes'
import { Types } from 'mongoose'
import stripe from '../../../config/stripe'
import config from '../../../config'
import ApiError from '../../../errors/ApiError'
import { Payment } from '../payment/payment.model'
import { MarketplaceCharge } from '../payment/marketplaceCharge'
import { isPlatformSale, platformSaleData } from '../payment/platformCharge'
import { createAuctionWinOrder } from '../payment/webhook.service'
import { Product } from '../product/product.model'
import { ShippingServices } from '../shipping/shipping.service'
import { User } from '../user/user.model'
import { AuctionItem } from './auction.model'

/**
 * Pay for an auction win inside the app (Stripe PaymentSheet) instead of the
 * Stripe Checkout web page.
 *
 * The win already has a pending Payment row (made when the auction closed,
 * together with a Checkout link kept as a fallback). This makes a
 * PaymentIntent for the bid plus shipping on the account the win was opened on:
 * AREIS's own, or (direct charges) the seller's connected account. On a direct
 * charge AREIS's application fee is its sale fee plus the shipping, so the
 * shipping money is there to buy the label with.
 * The buyer's shipping address comes from the sheet and is saved on the order.
 *
 * The order is created once the intent has succeeded: right away when the app
 * confirms, or from the payment_intent.succeeded webhook if the app never
 * gets that far. Both paths are idempotent.
 */

export type WinShippingAddress = {
  fullName?: string
  phone?: string
  street: string
  city: string
  state: string
  postalCode: string
  country: string
}

const findPendingWin = async (userId: string, paymentId: string) => {
  if (!Types.ObjectId.isValid(paymentId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Invalid payment id')
  }
  const payment: any = await Payment.findOne({
    _id: paymentId,
    userId: new Types.ObjectId(userId),
    'metadata.purchaseType': 'auction_win',
  })
  if (!payment) throw new ApiError(StatusCodes.NOT_FOUND, 'Auction win not found')
  return payment
}

const validAddress = (a: any): a is WinShippingAddress =>
  !!a && ['street', 'city', 'state', 'postalCode', 'country'].every(k => String(a[k] || '').trim())

/** Makes (or reuses) the PaymentIntent the app shows in PaymentSheet. */
const createWinIntent = async (
  userId: string,
  paymentId: string,
  shippingAddress: WinShippingAddress,
) => {
  if (!validAddress(shippingAddress)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'A full shipping address is required.')
  }
  const payment = await findPendingWin(userId, paymentId)
  if (payment.status === 'succeeded') {
    throw new ApiError(StatusCodes.CONFLICT, 'This win is already paid.')
  }
  if (payment.status !== 'pending') {
    throw new ApiError(StatusCodes.GONE, 'This payment link has expired.')
  }
  const meta = payment.metadata || {}
  const onPlatform = meta.chargeModel === 'separate_transfers'
  const account: string | undefined = onPlatform ? undefined : meta.stripeAccountId
  if (!account && !onPlatform) {
    throw new ApiError(StatusCodes.CONFLICT, 'The seller cannot take payments right now.')
  }
  const onAccount = account ? { stripeAccount: account } : undefined

  const [product, lot] = await Promise.all([
    Product.findById(meta.productId)
      .select('shippingWeight packageType packageDimensions')
      .lean(),
    AuctionItem.findById(meta.auctionItemId).select('streamId').lean(),
  ])
  const shippingQuote = await ShippingServices.quoteShowWinShipping({
    sellerId: String(meta.sellerId || ''),
    buyerId: String(meta.winnerId || userId),
    streamId: lot?.streamId ? String(lot.streamId) : undefined,
    product,
    address: shippingAddress,
  })
  const shippingCents = Math.round(shippingQuote.amount * 100)
  const bidCents = Math.round(Number(payment.amount) * 100)
  const amountCents = bidCents + shippingCents
  const fees = await MarketplaceCharge.getFeeSettings()
  const intentMeta = {
    purchaseType: 'auction_win',
    paymentRecordId: payment._id.toString(),
    productId: String(meta.productId || ''),
    sellerId: String(meta.sellerId || ''),
    winnerId: String(meta.winnerId || ''),
    auctionItemId: String(meta.auctionItemId || ''),
    shippingCents: String(shippingCents),
    shippingService: shippingQuote.service,
  }
  const applicationFee = Math.min(
    MarketplaceCharge.calculateSaleFee(Number(payment.amount), fees) + shippingCents,
    amountCents,
  )
  const shipping = {
    name: shippingAddress.fullName || 'Buyer',
    phone: shippingAddress.phone || undefined,
    address: {
      line1: shippingAddress.street,
      city: shippingAddress.city,
      state: shippingAddress.state,
      postal_code: shippingAddress.postalCode,
      country: shippingAddress.country,
    },
  }

  const sale = onPlatform
    ? await platformSaleData({
        buyerId: String(meta.winnerId || userId),
        sellerId: String(meta.sellerId || ''),
        itemSubtotal: bidCents / 100,
        shipping: shippingCents / 100,
        tax: 0,
        metadata: intentMeta,
      })
    : null
  const saleMeta = sale ? sale.intentData.metadata : intentMeta

  // Reuse an unpaid intent from an earlier attempt so retries don't pile up.
  let intent: any = null
  if (meta.sheetIntentId) {
    try {
      const existing = await stripe.paymentIntents.retrieve(meta.sheetIntentId, {}, onAccount)
      if (existing.status === 'succeeded') {
        await fulfillWinIntent(existing.id, account)
        throw new ApiError(StatusCodes.CONFLICT, 'This win is already paid.')
      }
      if (existing.status !== 'canceled' && existing.amount === amountCents) {
        intent = await stripe.paymentIntents.update(
          existing.id,
          {
            shipping,
            metadata: saleMeta,
            ...(!sale && { application_fee_amount: applicationFee }),
          },
          onAccount,
        )
      }
    } catch (err: any) {
      if (err instanceof ApiError) throw err
      intent = null
    }
  }
  if (!intent) {
    intent = await stripe.paymentIntents.create(
      {
        amount: amountCents,
        currency: 'usd',
        ...(sale ? sale.intentData : { application_fee_amount: applicationFee }),
        automatic_payment_methods: { enabled: true },
        description: `Auction win`,
        shipping,
        metadata: saleMeta,
      },
      onAccount,
    )
  }

  await Payment.updateOne(
    { _id: payment._id },
    {
      $set: {
        'metadata.sheetIntentId': intent.id,
        'metadata.shippingAddress': shippingAddress,
      },
    },
  )

  // Remember the address for next time if the buyer has none saved.
  User.updateOne(
    { _id: userId, 'address.presentAddress': { $in: [null, ''] } },
    {
      $set: {
        'address.presentAddress': shippingAddress.street,
        'address.city': shippingAddress.city,
        'address.postalCode': shippingAddress.postalCode,
        'address.country': shippingAddress.country,
      },
    },
  ).catch(() => {})

  return {
    clientSecret: intent.client_secret,
    paymentIntentId: intent.id,
    stripeAccountId: account,
    publishableKey: config.stripe.publishableKey,
    // What the buyer pays now, and how it splits.
    amount: amountCents / 100,
    itemAmount: bidCents / 100,
    shippingAmount: shippingCents / 100,
  }
}

/**
 * Creates the order for a succeeded win intent. Safe to call more than once.
 * `account` is the seller's account on a direct charge, nothing on AREIS's own.
 */
const fulfillWinIntent = async (intentId: string, account?: string): Promise<'paid' | 'pending'> => {
  const onAccount = account ? { stripeAccount: account } : undefined
  const intent: any = await stripe.paymentIntents.retrieve(intentId, {}, onAccount)
  if (intent.status !== 'succeeded') return 'pending'
  const meta = (intent.metadata || {}) as Record<string, string>
  if (meta.purchaseType !== 'auction_win' || !meta.paymentRecordId) return 'pending'

  const mongoSession = await Payment.startSession()
  mongoSession.startTransaction()
  const afterCommit: Array<() => Promise<void>> = []
  try {
    const payment: any = await Payment.findById(meta.paymentRecordId).session(mongoSession)
    if (!payment) throw new Error(`Payment ${meta.paymentRecordId} not found`)
    // On AREIS's own account every kind of payment lives side by side, so only
    // one this server made for this win may settle it. (Not just the newest:
    // changing the address makes a new one, and the first may still be paid.)
    if (
      !account &&
      (!isPlatformSale(intent) ||
        meta.areisBuyerId !== String(payment.userId) ||
        meta.areisItemCents !== String(Math.round(Number(payment.amount) * 100)))
    ) {
      throw new Error(`Payment ${intent.id} was not made for win ${meta.paymentRecordId}`)
    }
    if (payment.status === 'succeeded') {
      await mongoSession.commitTransaction()
      return 'paid'
    }
    payment.status = 'succeeded'
    payment.paymentIntentId = intent.id
    payment.markModified?.('metadata')
    await payment.save({ session: mongoSession })

    const saved = payment.metadata?.shippingAddress
    await createAuctionWinOrder({
      meta: {
        productId: meta.productId,
        sellerId: meta.sellerId,
        winnerId: meta.winnerId,
        auctionItemId: meta.auctionItemId,
        shippingCents: meta.shippingCents,
        shippingService: meta.shippingService,
      },
      totalPaid: (intent.amount_received || intent.amount || 0) / 100,
      paymentIntentId: intent.id,
      stripeAccountId: account,
      platformFee: (intent.application_fee_amount || 0) / 100,
      intent,
      mongoSession,
      afterCommit,
      shippingOverride: validAddress(saved) ? saved : undefined,
    })
    await mongoSession.commitTransaction()
  } catch (err) {
    await mongoSession.abortTransaction()
    throw err
  } finally {
    mongoSession.endSession()
  }

  for (const job of afterCommit) {
    await job().catch(err => console.error('[AuctionWin] seller notify failed:', err))
  }
  // Close the unused Checkout link so it can't be paid a second time.
  const sessionId = (await Payment.findById(meta.paymentRecordId).lean() as any)?.metadata?.checkoutSessionId
  if (sessionId) {
    stripe.checkout.sessions
      .expire(sessionId, {}, onAccount)
      .catch(() => {})
  }
  return 'paid'
}

/** Called by the app right after PaymentSheet reports success. */
const confirmWinIntent = async (userId: string, paymentId: string) => {
  const payment = await findPendingWin(userId, paymentId)
  if (payment.status === 'succeeded') return { status: 'paid' as const }
  const intentId = payment.metadata?.sheetIntentId
  const account = payment.metadata?.stripeAccountId
  if (!intentId || (!account && payment.metadata?.chargeModel !== 'separate_transfers')) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'No in-app payment was started for this win.')
  }
  return { status: await fulfillWinIntent(intentId, account) }
}

export const AuctionWinIntentServices = { createWinIntent, confirmWinIntent, fulfillWinIntent }
