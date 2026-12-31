import { USER_ROLES } from '../../../enum/user'
import { StatusCodes } from 'http-status-codes'
import ApiError from '../../../errors/ApiError'
import {
  IPaymentFilterables,
  IPayment,
  IPaymentPayload,
} from './payment.interface'
import { Payment } from './payment.model'
import { JwtPayload } from 'jsonwebtoken'
import { IPaginationOptions } from '../../../interfaces/pagination'
import { paginationHelper } from '../../../helpers/paginationHelper'
import { paymentSearchableFields } from './payment.constants'
import { Types } from 'mongoose'
import { User } from '../user/user.model'
import config from '../../../config'
import stripe from '../../../config/stripe'

import { Order } from '../order/order.model'
import { OrderRefundServices } from './orderRefund.service'
import { Product } from '../product/product.model'
import { MarketplaceCharge } from './marketplaceCharge'
import { chargeSavedCard, createSaleIntent, resolveSaleAmounts } from './platformCharge'
import { getOrCreateStripeCustomer, isMissingCustomer } from './platformCustomer'
import { WebhookService } from './webhook.service'
import { emailHelper } from '../../../helpers/emailHelper'
import { generatePDFInvoice } from '../../../helpers/invoiceHelper'
import { escapeRegex } from '../../../helpers/escapeRegex'


const SERVER_METADATA =
  /^(areis.*|paymentRecordId|chargeModel|stripeAccountId|sheetIntentId|checkoutSessionId)$/i

/**
 * The app's own notes on a payment, without the keys this server uses to
 * decide what a payment was for: those must never come from a request.
 */
const appMetadata = (sent: unknown): Record<string, string> => {
  const metadata: Record<string, string> = {}
  for (const [key, value] of Object.entries((sent as Record<string, unknown>) || {})) {
    if (SERVER_METADATA.test(key) || value === undefined || value === null) continue
    if (typeof value !== 'object') metadata[key] = String(value)
  }
  if (metadata.purchaseType === 'auction_win') metadata.purchaseType = 'buy_now'
  return metadata
}

const createCheckoutSession = async (
  user: JwtPayload,
  payload: IPaymentPayload,
): Promise<{
  clientSecret: string
  ephemeralKey: string
  customer: string
  paymentIntentId: string
  stripeAccountId?: string
  platformFee?: number
  publishableKey: string
}> => {
  try {
    const userData = await User.findById(user.userId)
    if (!userData) {
      throw new ApiError(StatusCodes.NOT_FOUND, 'User not found')
    }

    // ── Marketplace sale → charged as STRIPE_CHARGE_MODEL says ────────────
    //
    // The seller is resolved from the product, never taken from the request,
    // and the item price comes from the product record so the marketplace fee
    // cannot be dialled down by the client.
    const productId = (payload.metadata as any)?.productId
    if (productId && Types.ObjectId.isValid(String(productId))) {
      const product = await Product.findById(productId).select(
        'sellerId buyNowPrice estValue title isTradeOnly status stock',
      )

      // Refuse before charging: a payment for an item that is gone would go
      // through and only then fail to become an order.
      if (product && (product.status !== 'active' || Number(product.stock ?? 1) <= 0)) {
        throw new ApiError(StatusCodes.CONFLICT, 'Sorry, this item is no longer available.')
      }
      if (product && String(product.sellerId) === String(user.userId)) {
        throw new ApiError(StatusCodes.BAD_REQUEST, 'You cannot buy your own item.')
      }

      if (product?.isTradeOnly) {
        throw new ApiError(
          StatusCodes.BAD_REQUEST,
          'This item is listed for trade only and cannot be bought.',
        )
      }

      // Either way of charging needs an account the seller can be paid on.
      const payableAccount =
        await MarketplaceCharge.findPayableConnectedAccount(
          product?.sellerId?.toString(),
        )

      if (!product?.sellerId || !payableAccount) {
        throw new ApiError(
          StatusCodes.CONFLICT,
          'This item is unavailable for purchase until the seller enables Stripe payments and payouts.',
        )
      }

      const itemSubtotal = Number(
        product.buyNowPrice || product.estValue || 0,
      )
      const totalAmount = Number(payload.amount || 0)

      if (totalAmount + 0.005 < itemSubtotal) {
        throw new ApiError(
          StatusCodes.BAD_REQUEST,
          'Payment amount is lower than the item price.',
        )
      }

      const { shipping, tax } = resolveSaleAmounts({
        totalAmount,
        itemSubtotal,
        shipping: payload.shipping,
        tax: payload.tax,
      })
      const charge = await createSaleIntent({
        buyerId: user.userId.toString(),
        sellerId: product.sellerId.toString(),
        itemSubtotal,
        shipping,
        tax,
        currency: payload.currency || 'usd',
        metadata: {
          productId: String(productId),
          ...(payload.orderId && { orderId: payload.orderId.toString() }),
          ...appMetadata(payload.metadata),
        },
      })

      await Payment.create({
        userId: user.userId,
        orderId: payload.orderId,
        userEmail: userData.email,
        amount: totalAmount,
        currency: payload.currency || 'usd',
        paymentMethod: 'stripe',
        paymentIntentId: charge.paymentIntentId,
        status: 'pending',
        metadata: {
          ...appMetadata(payload.metadata),
          // Last, so the request's own metadata cannot change where a refund
          // goes or what the fee was.
          productId: String(productId),
          sellerId: product.sellerId.toString(),
          stripeAccountId: charge.stripeAccountId,
          chargeModel: charge.chargeModel,
          platformFeeCents: charge.saleFeeAmount,
        },
      })

      return {
        clientSecret: charge.clientSecret,
        ephemeralKey: charge.ephemeralKey,
        customer: charge.customer,
        paymentIntentId: charge.paymentIntentId,
        stripeAccountId: charge.stripeAccountId,
        platformFee: charge.saleFeeAmount / 100,
        publishableKey: config.stripe.publishableKey,
      }
    }

    // ── Everything else (tips, trade fees, subscriptions) stays on the
    //    platform account: there is no seller to pay out.
    const customerId = await getOrCreateStripeCustomer(userData)

    const ephemeralKey = await stripe.ephemeralKeys.create(
      { customer: customerId },
      { apiVersion: '2023-10-16' }
    )

    const paymentIntent = await stripe.paymentIntents.create({
      amount: Math.round(payload.amount * 100),
      currency: payload.currency || 'usd',
      customer: customerId,
      metadata: {
        userId: user.userId.toString(),
        ...(payload.bookingId && { bookingId: payload.bookingId.toString() }),
        ...(payload.orderId && { orderId: payload.orderId.toString() }),
        ...(payload.tradeOfferId && { tradeOfferId: payload.tradeOfferId.toString() }),
        ...appMetadata(payload.metadata),
      },
    })

    await Payment.create({
      userId: user.userId,
      bookingId: payload.bookingId,
      orderId: payload.orderId,
      tradeOfferId: payload.tradeOfferId,
      // The JWT carries no email; use the user record loaded above.
      userEmail: userData.email,
      amount: payload.amount,
      currency: payload.currency || 'usd',
      paymentMethod: 'stripe',
      paymentIntentId: paymentIntent.id,
      status: 'pending',
      metadata: {
        ...(payload.bookingId && { bookingId: payload.bookingId.toString() }),
        ...(payload.orderId && { orderId: payload.orderId.toString() }),
        ...(payload.tradeOfferId && { tradeOfferId: payload.tradeOfferId.toString() }),
        ...appMetadata(payload.metadata),
      },
    })

    return {
      clientSecret: paymentIntent.client_secret as string,
      ephemeralKey: ephemeralKey.secret as string,
      customer: customerId,
      paymentIntentId: paymentIntent.id,
      publishableKey: config.stripe.publishableKey,
    }
  } catch (error: unknown) {
    // Deliberate refusals (trade-only item, price too low, ...) keep their
    // own status and message; only unexpected failures become a 500.
    if (error instanceof ApiError) throw error
    const errorMessage =
      error instanceof Error ? error.message : 'Unknown error'
    throw new ApiError(
      StatusCodes.INTERNAL_SERVER_ERROR,
      `Checkout session creation failed: ${errorMessage}`,
    )
  }
}

const verifyCheckoutSession = async (sessionId: string): Promise<IPayment> => {
  try {
    let paymentStatus = '';
    let paymentIntentId = '';
    let metadata: any = {};
    let fullStripeObject: any = null;

    if (sessionId.startsWith('pi_')) {
      const intent = await stripe.paymentIntents.retrieve(sessionId);
      paymentStatus = intent.status === 'succeeded' ? 'paid' : intent.status;
      paymentIntentId = intent.id;
      metadata = intent.metadata;
      fullStripeObject = intent;
      
      console.log('🔍 Verifying Payment Intent:', intent.id)
    } else {
      const session = await stripe.checkout.sessions.retrieve(sessionId, {
        expand: ['payment_intent'],
      });
      paymentStatus = session.payment_status;
      paymentIntentId = (typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id) || '';
      metadata = session.metadata;
      fullStripeObject = session;

      console.log('🔍 Verifying Checkout Session:', session.id)
    }

    // Find payment record using either paymentIntentId (legacy/direct) or metadata.checkoutSessionId (correct for checkout)
    const payment = await Payment.findOne({
      $or: [
        { paymentIntentId: sessionId },
        { 'metadata.checkoutSessionId': sessionId },
        { paymentIntentId: paymentIntentId },
      ],
    }).populate('userId', 'name email')

    if (!payment) {
      throw new ApiError(StatusCodes.NOT_FOUND, 'Payment not found')
    }

    // Update payment status based on session or intent
    if (paymentStatus === 'paid' && payment.status !== 'succeeded') {
      const dbSession = await Payment.startSession()
      dbSession.startTransaction()

      try {
        // Update payment status
        payment.status = 'succeeded'
        payment.metadata = { ...payment.metadata, stripeData: fullStripeObject }
        await payment.save({ session: dbSession })

        // Booking and Wallet logic removed as requested

        // Send confirmation email
        const user = await payment.populate('userId')
        const userData = user.userId as unknown as {
          name: string
          email: string
        }

        if (userData) {
          await emailHelper.sendEmail({
            to: userData.email,
            subject: 'Payment Successful',
            html: `<p>Hi ${userData.name}, your payment of ${payment.amount} ${payment.currency} was successful.</p>`,
          })
        }

        await dbSession.commitTransaction()
      } catch (error) {
        await dbSession.abortTransaction()
        throw error
      } finally {
        dbSession.endSession()
      }
    } else if (
      (paymentStatus === 'unpaid' || paymentStatus === 'requires_payment_method') &&
      payment.status !== 'failed'
    ) {
      payment.status = 'failed'
      await payment.save()
    }

    return payment
  } catch (error: unknown) {
    const errorMessage =
      error instanceof Error ? error.message : 'Unknown error'
    throw new ApiError(
      StatusCodes.INTERNAL_SERVER_ERROR,
      `Payment verification failed: ${errorMessage}`,
    )
  }
}

// ============================================
// FLUTTER STRIPE INTEGRATION METHODS
// ============================================

/**
 * Create Payment Intent for Flutter App
 * Used by flutter_stripe SDK for native mobile payments
 *
 * Supports two modes:
 * 1. NEW CARD: No paymentMethodId → returns clientSecret for Flutter SDK to collect card
 * 2. SAVED CARD: paymentMethodId provided → attaches saved card & auto-confirms off-session
 */
const createPaymentIntent = async (
  user: JwtPayload,
  payload: IPaymentPayload,
): Promise<{
  clientSecret: string
  paymentIntentId: string
  amount: number
  status: string
  publishableKey?: string
}> => {
  try {
    // Determine payable amount from payload (as Booking is missing)
    const payableAmount =
      typeof payload.amount === 'number' ? Number(payload.amount.toFixed(2)) : 0

    if (payableAmount <= 0) {
      throw new ApiError(
        StatusCodes.BAD_REQUEST,
        'No payable amount found for this payment',
      )
    }

    // Trade-only listings are posted without seller approval, so they must
    // never be paid for. The app's 1-tap checkout sends the product id as
    // `orderId`, so check both places a product id can arrive.
    const candidateProductIds = [
      (payload.metadata as any)?.productId,
      payload.orderId,
    ]
      .map(id => (id ? String(id) : ''))
      .filter(id => Types.ObjectId.isValid(id))
    if (candidateProductIds.length) {
      const tradeOnly = await Product.exists({
        _id: { $in: candidateProductIds },
        isTradeOnly: true,
      })
      if (tradeOnly) {
        throw new ApiError(
          StatusCodes.BAD_REQUEST,
          'This item is listed for trade only and cannot be bought.',
        )
      }
    }

    // Get or create Stripe customer (needed for saved card payments)
    const userData = await User.findById(user.userId)
    if (!userData) throw new ApiError(StatusCodes.NOT_FOUND, 'User not found')

    // ── Buying an item with a saved card ("1-Tap" in the app) ─────────────
    // Same rules as every other sale: a direct charge on the seller's Stripe
    // account in USD, AREIS's cut taken as the application fee, and the item
    // price read from the product rather than trusted from the request.
    // This path used to charge the platform account in EUR with no fee and
    // nothing for the seller.
    const product = candidateProductIds.length
      ? await Product.findOne({ _id: { $in: candidateProductIds } }).select(
          'sellerId buyNowPrice estValue status stock isTradeOnly',
        )
      : null
    if (product) {
      if (product.status !== 'active' || Number(product.stock ?? 1) <= 0) {
        throw new ApiError(StatusCodes.CONFLICT, 'Sorry, this item is no longer available.')
      }
      if (String(product.sellerId) === String(user.userId)) {
        throw new ApiError(StatusCodes.BAD_REQUEST, 'You cannot buy your own item.')
      }
      const itemSubtotal = Number(product.buyNowPrice || product.estValue || 0)
      if (payableAmount + 0.005 < itemSubtotal) {
        throw new ApiError(StatusCodes.BAD_REQUEST, 'Payment amount is lower than the item price.')
      }
      const payable = await MarketplaceCharge.findPayableConnectedAccount(String(product.sellerId))
      if (!payable) {
        throw new ApiError(
          StatusCodes.CONFLICT,
          'This item is unavailable for purchase until the seller enables Stripe payments and payouts.',
        )
      }
      if (!payload.paymentMethodId) {
        // A new card is entered in the payment sheet, which uses the
        // checkout session endpoint; this endpoint only does saved cards.
        throw new ApiError(StatusCodes.BAD_REQUEST, 'Choose a saved card, or pay with a new card at checkout.')
      }

      const metadata: Record<string, string> = {
        purchaseType: 'buy_now',
        ...appMetadata(payload.metadata),
        // The product charged for is the one priced above, whatever was sent.
        productId: String(product._id),
      }
      const { shipping, tax } = resolveSaleAmounts({
        totalAmount: payableAmount,
        itemSubtotal,
        shipping: payload.shipping,
        tax: payload.tax,
      })
      let charge: Awaited<ReturnType<typeof chargeSavedCard>> = null
      try {
        charge = await chargeSavedCard({
          buyerId: String(user.userId),
          sellerId: String(product.sellerId),
          itemSubtotal,
          shipping,
          tax,
          paymentMethodId: payload.paymentMethodId,
          metadata,
        })
      } catch (error) {
        if (error instanceof ApiError) throw error
        const message = (error as { message?: string })?.message
        throw new ApiError(StatusCodes.PAYMENT_REQUIRED, message || 'Your saved card could not be charged.')
      }
      if (!charge) {
        throw new ApiError(
          StatusCodes.PAYMENT_REQUIRED,
          'Your saved card could not be charged. Try another card or pay at checkout.',
        )
      }

      await Payment.create({
        userId: user.userId,
        orderId: payload.orderId,
        userEmail: userData.email,
        amount: payableAmount,
        currency: 'usd',
        paymentMethod: 'stripe',
        paymentIntentId: charge.paymentIntentId,
        status: 'succeeded',
        metadata: {
          ...metadata,
          sellerId: String(product.sellerId),
          stripeAccountId: charge.stripeAccountId,
          chargeModel: charge.chargeModel,
          platformFeeCents: charge.saleFeeAmount,
          usedSavedCard: true,
        },
      })

      return {
        clientSecret: '',
        paymentIntentId: charge.paymentIntentId,
        amount: payableAmount,
        status: 'succeeded',
      }
    }

    const userEmail = userData.email

    const customerId = await getOrCreateStripeCustomer(userData)

    // Build PaymentIntent params
    const intentParams: any = {
      amount: Math.round(payableAmount * 100), // Convert to cents
      currency: 'usd',
      customer: customerId,
      metadata: {
        userId: user.userId,
        userEmail,
        ...(payload.bookingId && { bookingId: payload.bookingId.toString() }),
        ...(payload.orderId && { orderId: payload.orderId.toString() }),
        ...(payload.tradeOfferId && { tradeOfferId: payload.tradeOfferId.toString() }),
        ...appMetadata(payload.metadata),
      },
    }

    // If paymentMethodId is provided → pay with saved card (off-session)
    if (payload.paymentMethodId) {
      intentParams.payment_method = payload.paymentMethodId
      intentParams.off_session = true
      intentParams.confirm = true // Auto-confirm with saved card
    } else {
      // New card → Flutter SDK will collect card details using clientSecret
      intentParams.payment_method_types = ['card']
    }

    const paymentIntent = await stripe.paymentIntents.create(intentParams)

    // Create payment record
    await Payment.create({
      userId: user.userId,
      bookingId: payload.bookingId,
      orderId: payload.orderId,
      tradeOfferId: payload.tradeOfferId,
      userEmail,
      amount: payableAmount,
      currency: 'usd',
      paymentMethod: 'stripe',
      paymentIntentId: paymentIntent.id,
      status: paymentIntent.status === 'succeeded' ? 'succeeded' : 'pending',
      metadata: {
        userId: user.userId,
        ...(payload.bookingId && { bookingId: payload.bookingId.toString() }),
        ...(payload.orderId && { orderId: payload.orderId.toString() }),
        ...(payload.tradeOfferId && { tradeOfferId: payload.tradeOfferId.toString() }),
        usedSavedCard: !!payload.paymentMethodId,
        ...appMetadata(payload.metadata),
      },
    })

    return {
      clientSecret: paymentIntent.client_secret!,
      paymentIntentId: paymentIntent.id,
      amount: payableAmount,
      status: paymentIntent.status,
      publishableKey: config.stripe.publishableKey,
    }
  } catch (error: unknown) {
    if (error instanceof ApiError) throw error
    const errorMessage =
      error instanceof Error ? error.message : 'Unknown error'
    throw new ApiError(
      StatusCodes.INTERNAL_SERVER_ERROR,
      `Payment Intent creation failed: ${errorMessage}`,
    )
  }
}

/**
 * Create Ephemeral Key for Flutter Stripe SDK
 * Required for customer-scoped operations in flutter_stripe
 */
const createEphemeralKey = async (
  user: JwtPayload,
  apiVersion: string = '2025-05-28.basil',
): Promise<{ ephemeralKey: string }> => {
  try {
    const userData = await User.findById(user.userId)
    if (!userData) {
      throw new ApiError(StatusCodes.NOT_FOUND, 'User not found')
    }

    const customerId = await getOrCreateStripeCustomer(userData)

    // Create ephemeral key
    const ephemeralKey = await stripe.ephemeralKeys.create(
      { customer: customerId },
      { apiVersion: apiVersion },
    )

    return {
      ephemeralKey: ephemeralKey.secret!,
    }
  } catch (error: unknown) {
    const errorMessage =
      error instanceof Error ? error.message : 'Unknown error'
    throw new ApiError(
      StatusCodes.INTERNAL_SERVER_ERROR,
      `Ephemeral key creation failed: ${errorMessage}`,
    )
  }
}

/**
 * Handle Payment Intent Webhook Events
 * Processes payment_intent.succeeded events from Stripe
 */
const handlePaymentIntentWebhook = async (
  paymentIntent: Record<string, unknown> & { id?: string },
): Promise<void> => {
  try {
    const payment = await Payment.findOne({
      paymentIntentId: paymentIntent.id,
    })

    if (!payment) {
      console.error(`Payment not found for Payment Intent: ${paymentIntent.id}`)
      return
    }

    if (payment.status === 'succeeded') {
      console.log(`Payment already processed: ${paymentIntent.id}`)
      return
    }

    // Start MongoDB transaction
    const session = await Payment.startSession()
    session.startTransaction()

    try {
      // Update payment status
      payment.status = 'succeeded'
      payment.metadata = {
        ...payment.metadata,
        processedAt: new Date().toISOString(),
      }
      await payment.save({ session })

      await session.commitTransaction()
      console.log(`Payment processed successfully: ${paymentIntent.id}`)
    } catch (error) {
      await session.abortTransaction()
      throw error
    } finally {
      session.endSession()
    }
  } catch (error: unknown) {
    const errorMessage =
      error instanceof Error ? error.message : 'Unknown error'
    console.error(`Webhook processing failed: ${errorMessage}`)
    throw error
  }
}

// ============================================
// EXISTING METHODS
// ============================================

const getAllPayments = async (
  user: JwtPayload,
  filterables: IPaymentFilterables,
  pagination: IPaginationOptions,
) => {
  const { searchTerm, ...filterData } = filterables
  const { page, skip, limit, sortBy, sortOrder } =
    paginationHelper.calculatePagination(pagination)

  const andConditions = []

  // Search functionality
  if (searchTerm) {
    andConditions.push({
      $or: paymentSearchableFields.map(field => ({
        [field]: {
          $regex: escapeRegex(searchTerm),
          $options: 'i',
        },
      })),
    })
  }

  // Filter functionality
  if (Object.keys(filterData).length) {
    andConditions.push({
      $and: Object.entries(filterData).map(([key, value]) => ({
        [key]: value,
      })),
    })
  }

  // Regular users can only see their own payments
  if (
    user.activeRole === USER_ROLES.BUYER ||
    user.activeRole === USER_ROLES.SELLER
  ) {
    andConditions.push({
      userId: new Types.ObjectId(user.userId),
    })
  }

  const whereConditions = andConditions.length ? { $and: andConditions } : {}

  const [result, total] = await Promise.all([
    Payment.find(whereConditions)
      .skip(skip)
      .limit(limit)
      .sort({ [sortBy]: sortOrder })
      .populate('userId', 'name email')
      .populate({
        path: 'bookingId',
      }),
    Payment.countDocuments(whereConditions),
  ])

  return {
    meta: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
    data: result,
  }
}

const getSinglePayment = async (id: string): Promise<IPayment> => {
  if (!Types.ObjectId.isValid(id)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Invalid Payment ID')
  }

  const result = await Payment.findById(id).populate('userId', 'name email')

  if (!result) {
    throw new ApiError(
      StatusCodes.NOT_FOUND,
      'Requested payment not found, please try again with valid id',
    )
  }

  return result
}

const updatePayment = async (
  id: string,
  payload: Partial<IPayment>,
): Promise<IPayment | null> => {
  if (!Types.ObjectId.isValid(id)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Invalid Payment ID')
  }

  const result = await Payment.findByIdAndUpdate(
    new Types.ObjectId(id),
    { $set: payload },
    {
      new: true,
      runValidators: true,
    },
  ).populate('userId', 'name email')

  if (!result) {
    throw new ApiError(
      StatusCodes.NOT_FOUND,
      'Requested payment not found, please try again with valid id',
    )
  }

  return result
}

const refundPayment = async (
  id: string,
  reason?: string,
): Promise<IPayment> => {
  // The admin payments page lists payments by their Stripe id (pi_...).
  const byStripeId = id.startsWith('pi_')
  if (!byStripeId && !Types.ObjectId.isValid(id)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Invalid Payment ID')
  }

  const payment = byStripeId
    ? await Payment.findOne({ paymentIntentId: id })
    : await Payment.findById(id)
  if (!payment) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Payment not found')
  }

  if (payment.status !== 'succeeded') {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'Only successful payments can be refunded',
    )
  }

  // Process refund via Stripe
  try {
    let refundPaymentIntentId = payment.paymentIntentId
    const checkoutSessionId = payment.metadata?.checkoutSessionId

    // For checkout payments, paymentIntentId may hold session ID in older records.
    if (checkoutSessionId) {
      const checkoutSession = await stripe.checkout.sessions.retrieve(
        checkoutSessionId as string,
      )
      if (typeof checkoutSession.payment_intent === 'string') {
        refundPaymentIntentId = checkoutSession.payment_intent
      }
    }

    // A sale AREIS charged is refunded through its order, so the seller's
    // payout is stopped or taken back with it.
    const platformOrder = await Order.findOne({
      paymentIntentId: refundPaymentIntentId,
      chargeModel: 'separate_transfers',
    })
    let refundId: string | undefined
    if (platformOrder) {
      refundId = (await OrderRefundServices.refundOrder(platformOrder)).refundId
      platformOrder.paymentStatus = 'refunded'
      if (platformOrder.deliveryStatus !== 'delivered') {
        platformOrder.deliveryStatus = 'cancelled'
        platformOrder.cancelReason = 'Refunded by AREIS'
      }
      await platformOrder.save()
      await Product.updateOne(
        { _id: platformOrder.productId },
        { $inc: { stock: 1 }, $set: { status: 'active' } },
      )
    } else {
      // Marketplace charges live on the seller's connected account; the
      // reversal has to be issued there, against the seller's balance.
      const refund = await MarketplaceCharge.refundMarketplacePayment({
        paymentIntentId: refundPaymentIntentId,
        stripeAccountId: await MarketplaceCharge.findChargeAccount({
          paymentIntentId: refundPaymentIntentId,
          recordedAccountId: payment.metadata?.stripeAccountId as
            | string
            | undefined,
          sellerId: payment.metadata?.sellerId as string | undefined,
        }),
        amount: payment.amount,
        reason: reason ? 'requested_by_customer' : 'duplicate',
      })
      refundId = refund.id
    }

    const dbSession = await Payment.startSession()
    dbSession.startTransaction()

    let result: IPayment | null = null
    try {
      result = await Payment.findByIdAndUpdate(
        payment._id,
        {
          status: 'refunded',
          refundAmount: payment.amount,
          refundReason: reason,
          metadata: { ...payment.metadata, refundId },
        },
        { new: true, runValidators: true, session: dbSession },
      ).populate('userId', 'name email')

      // Booking logic removed as requested

      await dbSession.commitTransaction()
    } catch (error) {
      await dbSession.abortTransaction()
      throw error
    } finally {
      dbSession.endSession()
    }

    return result!
  } catch (error: unknown) {
    const errorMessage =
      error instanceof Error ? error.message : 'Unknown error'
    throw new ApiError(
      StatusCodes.INTERNAL_SERVER_ERROR,
      `Refund failed: ${errorMessage}`,
    )
  }
}

const getMyPayments = async (
  user: JwtPayload,
  pagination: IPaginationOptions,
) => {
  const { page, skip, limit, sortBy, sortOrder } =
    paginationHelper.calculatePagination(pagination)

  const [result, total] = await Promise.all([
    Payment.find({ userId: new Types.ObjectId(user.userId) })
      .skip(skip)
      .limit(limit)
      .sort({ [sortBy]: sortOrder })
      .populate('userId', 'name email'),
    Payment.countDocuments({ userId: new Types.ObjectId(user.userId) }),
  ])

  return {
    meta: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
    data: result,
  }
}

const generateInvoice = async (id: string): Promise<string | Buffer> => {
  if (!Types.ObjectId.isValid(id)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Invalid Payment ID')
  }

  const payment = await Payment.findById(id)
    .populate('userId')
    .populate('bookingId')

  if (!payment) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Payment not found')
  }

  // 1. If it's a Stripe payment, try to get the official receipt URL
  if (
    payment.paymentIntentId &&
    payment.status === 'succeeded' &&
    payment.paymentMethod === 'stripe'
  ) {
    try {
      const pi = await stripe.paymentIntents.retrieve(payment.paymentIntentId)
      if (pi.latest_charge) {
        const charge = await stripe.charges.retrieve(pi.latest_charge as string)
        if (charge.receipt_url) {
          return charge.receipt_url
        }
      }
    } catch (error) {
      console.error('Failed to fetch stripe receipt:', error)
    }
  }

  // 2. Fallback to custom PDF invoice generation
  return await generatePDFInvoice(payment as unknown as IPayment)
}

/**
 * Create Setup Intent to save payment method for future use
 */
const createSetupIntent = async (
  user: JwtPayload,
): Promise<{ clientSecret: string }> => {
  const userData = await User.findById(user.userId)
  if (!userData) throw new ApiError(StatusCodes.NOT_FOUND, 'User not found')

  const customerId = await getOrCreateStripeCustomer(userData)

  const setupIntent = await stripe.setupIntents.create({
    customer: customerId,
    payment_method_types: ['card'],
  })

  return {
    clientSecret: setupIntent.client_secret!,
  }
}

/**
 * List all saved payment methods for a user
 */
const getMyPaymentMethods = async (user: JwtPayload) => {
  const userData = await User.findById(user.userId)
  if (!userData?.stripeCustomerId) return []

  let paymentMethods: import('stripe').Stripe.ApiList<import('stripe').Stripe.PaymentMethod>
  let customer: import('stripe').Stripe.Customer
  try {
    const found: any = await stripe.customers.retrieve(userData.stripeCustomerId)
    if (found?.deleted) throw Object.assign(new Error('No such customer'), { code: 'resource_missing' })
    customer = found
    paymentMethods = await stripe.paymentMethods.list({
      customer: userData.stripeCustomerId,
      type: 'card',
    })
  } catch (err: any) {
    // A customer from old Stripe keys has no cards here. Forget it, so the
    // next checkout or "add card" makes a fresh one.
    if (!isMissingCustomer(err)) throw err
    userData.stripeCustomerId = undefined
    await userData.save()
    return []
  }
  const defaultPaymentMethodId =
    customer.invoice_settings?.default_payment_method

  return paymentMethods.data.map(pm => ({
    id: pm.id,
    brand: pm.card?.brand,
    last4: pm.card?.last4,
    expMonth: pm.card?.exp_month,
    expYear: pm.card?.exp_year,
    isDefault: pm.id === defaultPaymentMethodId,
  }))
}

/**
 * Delete a saved payment method
 */
const deletePaymentMethod = async (
  user: JwtPayload,
  paymentMethodId: string,
) => {
  const userData = await User.findById(user.userId)
  if (!userData?.stripeCustomerId)
    throw new ApiError(StatusCodes.BAD_REQUEST, 'No stripe customer found')

  // Verify ownership (optional check, Stripe handles detachment but good for safety)
  const pm = await stripe.paymentMethods.retrieve(paymentMethodId)
  if (pm.customer !== userData.stripeCustomerId) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      'Payment method does not belong to this user',
    )
  }

  await stripe.paymentMethods.detach(paymentMethodId)
  return { success: true }
}

/**
 * Set a payment method as default
 */
const setDefaultPaymentMethod = async (
  user: JwtPayload,
  paymentMethodId: string,
) => {
  const userData = await User.findById(user.userId)
  if (!userData?.stripeCustomerId)
    throw new ApiError(StatusCodes.BAD_REQUEST, 'No stripe customer found')

  await stripe.customers.update(userData.stripeCustomerId, {
    invoice_settings: {
      default_payment_method: paymentMethodId,
    },
  })

  return { success: true }
}

export const PaymentServices = {
  getAllPayments,
  getSinglePayment,
  updatePayment,
  refundPayment,
  getMyPayments,
  createCheckoutSession,
  verifyCheckoutSession,
  handleWebhook: WebhookService.handleWebhook,
  createPaymentIntent,
  createEphemeralKey,
  handlePaymentIntentWebhook,
  generateInvoice,
  createSetupIntent,
  getMyPaymentMethods,
  deletePaymentMethod,
  setDefaultPaymentMethod,
}
