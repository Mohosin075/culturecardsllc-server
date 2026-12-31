import { StatusCodes } from 'http-status-codes'
import { savedDeliveryAddress } from '../order/orderAddress'
import stripe from '../../../config/stripe'
import ApiError from '../../../errors/ApiError'
import { Payment } from './payment.model'
import { emailHelper } from '../../../helpers/emailHelper'
import { Order } from '../order/order.model'
import { AuctionItem } from '../auction/auction.model'
import { Product } from '../product/product.model'
import { TradeOffer } from '../trade/trade.model'
import { Chat } from '../chat/chat.model'
import { Message } from '../message/message.model'
import { io } from '../../../server'
import { User } from '../user/user.model'
import { initializeOrderShipping } from '../../../helpers/shippingHelper'
import { TradeVoteServices } from '../trade/tradeVote.service'
import { PartnerService } from '../partner/partner.service'
import { notifySellerOfNewOrder } from '../order/order.service'
import { NotificationType } from '../notification/notification.interface'
import { notifyUser } from '../notification/notify'
import { isPlatformSale, orderMoneyFromIntent } from './platformCharge'
import { SellerPayoutServices } from './sellerPayout.service'

/** AREIS's application fee on a Stripe payment intent, in dollars. */
const platformFeeOf = (paymentIntent: unknown): number => {
  const cents = (paymentIntent as { application_fee_amount?: number | null } | null)
    ?.application_fee_amount
  return typeof cents === 'number' ? cents / 100 : 0
}

/**
 * Creates the order for a paid auction win and tells the seller. Shared by the
 * Stripe Checkout path and the in-app PaymentSheet path. Runs inside the
 * caller's Mongo transaction; seller alerts run after it commits.
 */
export const createAuctionWinOrder = async (args: {
  meta: Record<string, string>
  totalPaid: number
  paymentIntentId: string
  stripeAccountId?: string
  platformFee: number
  mongoSession: any
  afterCommit: Array<() => Promise<void>>
  shippingOverride?: Record<string, unknown>
  /** The payment itself, when AREIS charged it; the split is read from it. */
  intent?: any
}): Promise<void> => {
  const { meta, totalPaid, paymentIntentId, stripeAccountId, platformFee, mongoSession, afterCommit, shippingOverride } = args
  const product = await Product.findById(meta.productId).session(mongoSession)
  if (product) {
    // Shipping is charged with the win and kept by AREIS to buy the label.
    const shipping = Math.min(Number(meta.shippingCents) || 0, Math.round(totalPaid * 100)) / 100
    const itemSubtotal = Math.round((totalPaid - shipping) * 100) / 100
    const money = isPlatformSale(args.intent)
      ? await orderMoneyFromIntent(args.intent)
      : null
    const buyerUser = await User.findById(meta.winnerId).session(mongoSession)
    const shippingAddress = shippingOverride || savedDeliveryAddress(buyerUser)

    const auction = meta.auctionItemId
      ? await AuctionItem.findById(meta.auctionItemId).select('streamId').session(mongoSession)
      : null

    const orderPayload: any = {
      buyerId: meta.winnerId,
      sellerId: meta.sellerId,
      streamId: auction?.streamId,
      productId: meta.productId,
      purchaseType: 'auction_win' as const,
      paymentIntentId,
      stripeAccountId,
      paymentStatus: 'paid' as const,
      deliveryStatus: 'pending' as const,
      shippingAddress,
      amountDetails: {
        itemSubtotal,
        shipping,
        taxes: 0,
        processingFee: 0,
        charityContribution: 0,
        totalPaid: totalPaid,
        platformFee: Math.max(0, Math.round((platformFee - shipping) * 100) / 100),
        shippingHeld: shipping,
        ...money?.amountDetails,
      },
      ...money?.order,
      ...(meta.shippingService && { shippingService: meta.shippingService }),
    }

    await initializeOrderShipping(orderPayload, product)

    // Create order
    const [order] = await Order.create([orderPayload], { session: mongoSession })
    // Tell the seller right away (in-app notification, socket, push).
    afterCommit.push(() =>
      notifySellerOfNewOrder(order as any, product.title, product.images?.[0]),
    )
    afterCommit.push(async () => {
      await SellerPayoutServices.releaseIfDue(String((order as any)._id))
    })

    // Record partner commission (50/50 split)
    PartnerService.recordCommissionForOrder({
      buyerId: meta.winnerId,
      orderId: (order as any)._id.toString(),
      transactionAmount: itemSubtotal,
    }).catch(err => console.error('Partner commission error in webhook:', err))

    // Decrement product stock by 1; mark status as sold only when remaining stock reaches 0
    const currentStock = typeof product.stock === 'number' ? product.stock : 1
    const newStock = Math.max(0, currentStock - 1)
    const newStatus = newStock > 0 ? 'active' : 'sold'
    await Product.findByIdAndUpdate(
      meta.productId,
      { status: newStatus, stock: newStock },
      { session: mongoSession },
    )

    // Chat message to seller
    const chat = await Chat.findOne({
      participants: { $all: [meta.winnerId, meta.sellerId] },
    })
    if (chat) {
      await Message.create(
        [
          {
            chatId: chat._id,
            sender: meta.winnerId,
            text: `🏆 Auction Won! Payment complete. Order #${(order as any)._id.toString().substring(0, 8).toUpperCase()} created.`,
            messageType: 'order_update',
            seen: false,
            metadata: { orderId: (order as any)._id.toString(), statusLabel: 'AUCTION WON 🏆' },
          },
        ],
        { session: mongoSession },
      )
    }

    // Socket notify seller
    if (io) {
      io.to(meta.sellerId).emit('auction-payment-received', {
        orderId: (order as any)._id.toString(),
        productId: meta.productId,
        message: 'Auction payment received! Order created.',
      })
    }
  }
}

const handleCheckoutSessionCompleted = async (
  sessionData: Record<string, unknown> & { id: string },
  stripeAccountId?: string,
): Promise<void> => {
  try {
    console.log('🔔 Processing Checkout Session Completed:', sessionData.id)
    const sessionWithDetails = await stripe.checkout.sessions.retrieve(
      sessionData.id,
      {
        expand: ['payment_intent', 'line_items'],
      },
      stripeAccountId ? { stripeAccount: stripeAccountId } : undefined,
    )

    if (sessionWithDetails.payment_status === 'unpaid') return

    let lookupId: string
    if (typeof sessionWithDetails.payment_intent === 'string') {
      lookupId = sessionWithDetails.payment_intent
    } else if (sessionWithDetails.payment_intent?.id) {
      lookupId = sessionWithDetails.payment_intent.id
    } else {
      lookupId = sessionWithDetails.id
    }

    const mongoSession = await Payment.startSession()
    mongoSession.startTransaction()
    // Work that must wait until the transaction has committed.
    const afterCommit: Array<() => Promise<void>> = []

    try {
      const payment = await Payment.findOne({
        $or: [
          { paymentIntentId: lookupId },
          { 'metadata.checkoutSessionId': sessionWithDetails.id },
        ],
      }).session(mongoSession)

      if (!payment) {
        throw new Error(`Payment not found for session: ${sessionWithDetails.id}`)
      }

      if (payment.status === 'succeeded') {
        await mongoSession.commitTransaction()
        // An auction win already paid in the app (PaymentSheet) and then paid
        // again on the old Checkout link: give the second payment back.
        const purchase = (sessionWithDetails.metadata as any)?.purchaseType
        if (
          purchase === 'auction_win' &&
          payment.paymentIntentId &&
          payment.paymentIntentId !== lookupId &&
          lookupId.startsWith('pi_')
        ) {
          await stripe.refunds
            .create(
              // Only a payment on the seller's account carries an AREIS fee.
              stripeAccountId
                ? { payment_intent: lookupId, refund_application_fee: true }
                : { payment_intent: lookupId },
              {
                idempotencyKey: `duplicate-win-refund-${lookupId}`,
                ...(stripeAccountId && { stripeAccount: stripeAccountId }),
              },
            )
            .then(() => console.log(`[AuctionWin] Refunded duplicate checkout payment ${lookupId}`))
            .catch(err => console.error(`[AuctionWin] Duplicate refund failed for ${lookupId}:`, err?.message))
        }
        return
      }

      payment.status = 'succeeded'
      payment.paymentIntentId = lookupId
      payment.metadata = { ...payment.metadata, ...sessionWithDetails }
      await payment.save({ session: mongoSession })

      const meta = (sessionWithDetails.metadata || {}) as Record<string, string>
      const purchaseType = meta.purchaseType

      // ─── BUY NOW: update order paymentStatus + product status ───────────────────
      if (purchaseType === 'buy_now' && meta.orderId) {
        const paidOrder = await Order.findByIdAndUpdate(
          meta.orderId,
          { paymentStatus: 'paid' },
          { session: mongoSession, new: true },
        )
        if (meta.productId) {
          await Product.findByIdAndUpdate(
            meta.productId,
            { status: 'sold' },
            { session: mongoSession },
          )
        }

        if (paidOrder) {
          const paidOrderAny = paidOrder as any
          const totalPaid = (sessionWithDetails.amount_total || 0) / 100 || paidOrderAny.amountDetails?.totalPaid || 0
          PartnerService.recordCommissionForOrder({
            buyerId: paidOrderAny.buyerId?.toString(),
            orderId: paidOrderAny._id?.toString(),
            transactionAmount: totalPaid,
          }).catch(err => console.error('Partner commission error for buy_now:', err))
        }
      }

      // ─── AUCTION WIN: create order + mark product sold ─────────────────────────
      if (purchaseType === 'auction_win' && meta.productId && meta.winnerId && meta.sellerId) {
        await createAuctionWinOrder({
          meta,
          totalPaid: (sessionWithDetails.amount_total || 0) / 100,
          paymentIntentId: lookupId,
          stripeAccountId,
          platformFee: platformFeeOf(sessionWithDetails.payment_intent),
          intent: sessionWithDetails.payment_intent,
          mongoSession,
          afterCommit,
        })
      }

      // ─── TRADE SUPPLEMENT: complete trade ownership swap ─────────────────────
      if (purchaseType === 'trade_supplement' && meta.tradeOfferId) {
        const tradeOffer = await TradeOffer.findById(meta.tradeOfferId).session(mongoSession) as any
        if (tradeOffer && tradeOffer.status === 'accepted') {
          // Swap ownership
          await Product.findByIdAndUpdate(
            meta.senderProductId,
            { sellerId: meta.receiverId, status: 'active' },
            { session: mongoSession },
          )
          await Product.findByIdAndUpdate(
            meta.receiverProductId,
            { sellerId: meta.senderId, status: 'active' },
            { session: mongoSession },
          )

          tradeOffer.status = 'completed'
          tradeOffer.escrowStatus = 'released'
          await tradeOffer.save({ session: mongoSession })

          // Chat message
          const chat = await Chat.findOne({
            participants: { $all: [meta.senderId, meta.receiverId] },
          })
          if (chat) {
            await Message.create(
              [
                {
                  chatId: chat._id,
                  sender: meta.senderId,
                  text: 'Trade completed! Payment received and items exchanged. ✅',
                  messageType: 'trade_proposal',
                  seen: false,
                  metadata: { tradeOfferId: meta.tradeOfferId, statusLabel: 'TRADE COMPLETED ✅' },
                },
              ],
              { session: mongoSession },
            )
          }

          // Notify both parties
          if (io) {
            [meta.senderId, meta.receiverId].forEach(uid => {
              io!.to(uid).emit('trade-completed', {
                tradeOfferId: meta.tradeOfferId,
                message: 'Trade completed! Ownership transferred. ✅',
              })
            })
          }

          // Create Community Trade Vote entry (non-blocking)
          TradeVoteServices.createTradeVoteFromCompletedTrade(tradeOffer).catch(
            err => console.error('Failed to auto-create trade vote on supplement:', err),
          )
        }
      }
      // ─── PRODUCT BOOST: update product isFeatured + boostedUntil ───────────────
      if (purchaseType === 'product_boost' && meta.productId) {
        const durationDays = Number(meta.boostDurationDays || '7')
        const boostedUntil = new Date()
        boostedUntil.setDate(boostedUntil.getDate() + durationDays)

        await Product.findByIdAndUpdate(
          meta.productId,
          { isFeatured: true, boostedUntil },
          { session: mongoSession },
        )
      }

      await mongoSession.commitTransaction()
      console.log(`✅ Payment processed: ${sessionWithDetails.id} [${purchaseType || 'unknown'}]`)

      for (const job of afterCommit) {
        await job().catch(err => console.error('Post-payment notify failed:', err))
      }

      if (purchaseType === 'auction_win' && meta.winnerId) {
        notifyUser(
          meta.winnerId,
          'Payment confirmed',
          'Thanks! Your auction win is paid. The seller will ship it soon.',
          NotificationType.PAYMENT_SUCCESS,
          { productId: meta.productId },
        )
      }

      // Send confirmation email
      await emailHelper.sendEmail({
        to: payment.userEmail,
        subject: 'Payment Successful ✅',
        html: `<p>Your payment was processed successfully. Thank you for using AREIS!</p>`,
      })
    } catch (error) {
      await mongoSession.abortTransaction()
      throw error
    } finally {
      mongoSession.endSession()
    }
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error'
    throw new ApiError(
      StatusCodes.INTERNAL_SERVER_ERROR,
      `Checkout processing failed: ${errorMessage}`,
    )
  }
}

const handleCheckoutSessionExpired = async (
  session: Record<string, unknown> & { id: string },
): Promise<void> => {
  const mongoSession = await Payment.startSession()
  mongoSession.startTransaction()

  try {
    const payment = await Payment.findOne({
      $or: [
        { paymentIntentId: session.id },
        { 'metadata.checkoutSessionId': session.id },
      ],
    }).session(mongoSession)

    // A win paid another way (in-app PaymentSheet) is not undone when its
    // unused Checkout link expires.
    if (payment && payment.status !== 'succeeded') {
      payment.status = 'failed'
      payment.metadata = { ...payment.metadata, ...session, expired: true }
      await payment.save({ session: mongoSession })

      const metadata = (payment.metadata || {}) as Record<string, string>
      const purchaseType = metadata.purchaseType || ((session.metadata as any)?.purchaseType as string)
      const productId = metadata.productId || ((session.metadata as any)?.productId as string)

      if (purchaseType === 'auction_win' && productId) {
        await Product.findByIdAndUpdate(
          productId,
          { status: 'active' },
          { session: mongoSession },
        )
        console.log(`[Webhook-Expiry] Reverted product ${productId} status to active (Auction Win expired)`)
      }
    }

    await mongoSession.commitTransaction()
  } catch (error) {
    await mongoSession.abortTransaction()
    throw error
  } finally {
    mongoSession.endSession()
  }
}

const handlePaymentSuccess = async (
  paymentIntent: Record<string, unknown> & {
    id: string
    metadata?: Record<string, string>
  },
): Promise<void> => {
  const mongoSession = await Payment.startSession()
  mongoSession.startTransaction()

  try {
    // STRICT LOOKUP: First try paymentIntentId
    let payment = await Payment.findOne({
      paymentIntentId: paymentIntent.id,
    }).session(mongoSession)

    // FALLBACK LOOKUP: Use bookingId from metadata
    if (!payment) {
      const metadata = paymentIntent.metadata || {}
      const bookingId = metadata.bookingId

      if (bookingId) {
        payment = await Payment.findOne({
          bookingId,
          status: 'pending',
        })
          .sort({ createdAt: -1 })
          .session(mongoSession)

        if (payment) {
          payment.paymentIntentId = paymentIntent.id
        } else {
          console.log(
            `⚠️ No record found for bookingId: ${bookingId} with status: pending`,
          )
        }
      } else {
        console.log(
          '❌ No bookingId found in metadata. Cannot perform fallback lookup.',
        )
      }
    }

    if (!payment) {
      await mongoSession.commitTransaction()
      return
    }

    // Check if already processed
    if (payment.status === 'succeeded') {
      await mongoSession.commitTransaction()
      return
    }

    // Update payment
    payment.status = 'succeeded'
    // Ensure we don't overwrite crucial metadata if it exists
    payment.metadata = { ...payment.metadata, ...paymentIntent }
    await payment.save({ session: mongoSession })

    // Booking and Wallet logic removed as requested
    await mongoSession.commitTransaction()
    console.log(`Successfully processed payment intent: ${paymentIntent.id}`)

    // Send email
    if (payment.userEmail) {
      await emailHelper.sendEmail({
        to: payment.userEmail,
        subject: 'Payment Successful',
        html: `<p>Your payment was successful.</p>`,
      })
    }
  } catch (error) {
    await mongoSession.abortTransaction()
    throw error
  } finally {
    mongoSession.endSession()
  }
}

const handlePaymentFailure = async (
  paymentIntent: Record<string, unknown> & {
    id: string
    metadata?: Record<string, string>
  },
): Promise<void> => {
  const mongoSession = await Payment.startSession()
  mongoSession.startTransaction()

  try {
    let payment = await Payment.findOne({
      paymentIntentId: paymentIntent.id,
    }).session(mongoSession)

    // Fallback for failure too
    if (
      !payment &&
      paymentIntent.metadata &&
      paymentIntent.metadata.bookingId
    ) {
      payment = await Payment.findOne({
        bookingId: paymentIntent.metadata.bookingId,
      }).session(mongoSession)
    }

    const alreadyFailed = payment?.status === 'failed'
    if (payment) {
      payment.status = 'failed'
      payment.metadata = { ...payment.metadata, ...paymentIntent }
      await payment.save({ session: mongoSession })
    }

    await mongoSession.commitTransaction()

    if (payment && !alreadyFailed && (payment as any).userId) {
      notifyUser(
        (payment as any).userId,
        "Payment didn't go through",
        'Your card was declined or the payment was not completed. Open My purchases to try again.',
        NotificationType.PAYMENT_FAILED,
        { paymentId: payment._id.toString() },
      )
    }
  } catch (error) {
    await mongoSession.abortTransaction()
    throw error
  } finally {
    mongoSession.endSession()
  }
}

export const WebhookService = {
  // Also used to settle a checkout we look up directly (when a webhook was
  // missed, or locally where Stripe can't reach the server).
  handleCheckoutSessionCompleted,
  handleCheckoutSessionExpired,
  handleWebhook: async (payload: {
    body: string | Buffer
    headers?: any
  }): Promise<void> => {
    try {
      const event = JSON.parse(payload.body.toString())
      console.log(`Processing webhook: ${event.type}`)

      switch (event.type) {
        case 'checkout.session.completed':
          await handleCheckoutSessionCompleted(event.data.object, event.account)
          break
        case 'checkout.session.expired':
          await handleCheckoutSessionExpired(event.data.object)
          break
        case 'payment_intent.succeeded':
          await handlePaymentSuccess(event.data.object)
          break
        case 'payment_intent.payment_failed':
          await handlePaymentFailure(event.data.object)
          break
        default:
          console.log(`Unhandled event type: ${event.type}`)
      }
    } catch (error: unknown) {
      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error'
      console.error('Webhook processing error:', errorMessage)
      throw new ApiError(
        StatusCodes.INTERNAL_SERVER_ERROR,
        `Webhook processing failed: ${errorMessage}`,
      )
    }
  },
}
