import { StatusCodes } from 'http-status-codes'
import Stripe from 'stripe'
import stripe from '../../../config/stripe'
import ApiError from '../../../errors/ApiError'
import { SystemSettings } from '../dashboard/settings.model'
import { NotificationType } from '../notification/notification.interface'
import { notifyUser } from '../notification/notify'
import { IOrder } from '../order/order.interface'
import { Order } from '../order/order.model'
import { DisputeRecord, RefundRequest } from '../refund/refund.model'
import { findPayableConnectedAccount } from './marketplaceCharge'
import { sellerShareAfterRefund, splitSale, toCents } from './saleSplit'

/**
 * Sends sellers their part of the sales AREIS charged.
 *
 * The money waits on the AREIS balance (`held`) until delivery is proven by the
 * carrier, the buyer or an admin. A seller marking their own order delivered
 * proves nothing. Trusted sellers can be paid sooner, see SystemSettings.
 *
 * An order is claimed in the database (`pending`) before Stripe is asked, so
 * two runs can never both send it, and a refund cannot start in the middle.
 */

/** After this long a claim belongs to a run that died, and may be taken over. */
export const STALE_CLAIM_MS = 10 * 60 * 1000

const MOVING = ['in_transit', 'out_for_delivery', 'delivered']

export type PayoutRules = {
  releaseTrigger: 'delivered' | 'in_transit'
  trustedSellerEnabled: boolean
  trustedReleaseTrigger: 'delivered' | 'in_transit' | 'immediate'
  trustedMinDeliveredSales: number
  trustedMaxRefundPercent: number
  trustedMaxDisputePercent: number
}

export const DEFAULT_PAYOUT_RULES: PayoutRules = {
  releaseTrigger: 'delivered',
  trustedSellerEnabled: true,
  trustedReleaseTrigger: 'in_transit',
  trustedMinDeliveredSales: 500,
  trustedMaxRefundPercent: 3,
  trustedMaxDisputePercent: 0.75,
}

export const getPayoutRules = async (): Promise<PayoutRules> => {
  const settings = await SystemSettings.findOne().lean()
  const saved = (settings as any)?.payoutRules || {}
  const rules: any = { ...DEFAULT_PAYOUT_RULES }
  for (const key of Object.keys(DEFAULT_PAYOUT_RULES)) {
    if (saved[key] !== undefined && saved[key] !== null) rules[key] = saved[key]
  }
  return rules
}

const isSeparate = (order: Partial<IOrder>): boolean =>
  order.chargeModel === 'separate_transfers'

/** Cents of the order that went back to the buyer, by refund or lost dispute. */
export const givenBackCents = (order: Partial<IOrder>): number =>
  toCents(order.refundedAmount || 0) + toCents(order.disputeLostAmount || 0)

/** Cents the seller is owed for this order in total, after refunds. */
export const sellerPayableCents = (order: Partial<IOrder>): number =>
  sellerShareAfterRefund(
    toCents(order.sellerNetAmount || 0),
    toCents(order.amountDetails?.totalPaid || 0),
    givenBackCents(order),
  )

/** Stripe said no, as opposed to "we never heard back". */
export const isDefiniteRefusal = (error: unknown): boolean =>
  error instanceof Stripe.errors.StripeError &&
  !['StripeConnectionError', 'StripeAPIError', 'StripeRateLimitError'].includes(
    error.type,
  )

export const readCharge = (chargeId: string): Promise<Stripe.Charge> =>
  stripe.charges.retrieve(chargeId, { expand: ['balance_transaction'] })

/**
 * A transfer already made for this order that we failed to write down (the
 * server stopped between Stripe and the database).
 */
export const findTransferFor = async (
  orderId: string,
  charge: Stripe.Charge,
): Promise<Stripe.Transfer | undefined> => {
  if (!charge.transfer_group) return undefined
  const found = await stripe.transfers.list({
    transfer_group: charge.transfer_group,
    limit: 100,
  })
  return found.data.find(t => t.metadata?.areisOrderId === orderId)
}

// ── Trusted sellers ─────────────────────────────────────────────────────────

export type SellerTrust = {
  trusted: boolean
  deliveredSales: number
  refundPercent: number
  disputePercent: number
}

/** The rule itself, apart from the counting. */
export const meetsTrustRules = (
  counts: { delivered: number; sales: number; refunded: number; disputed: number },
  rules: PayoutRules,
): SellerTrust => {
  const percent = (n: number) => (counts.sales > 0 ? (n / counts.sales) * 100 : 0)
  const refundPercent = percent(counts.refunded)
  const disputePercent = percent(counts.disputed)
  return {
    trusted:
      rules.trustedSellerEnabled &&
      counts.delivered >= rules.trustedMinDeliveredSales &&
      refundPercent <= rules.trustedMaxRefundPercent &&
      disputePercent <= rules.trustedMaxDisputePercent,
    deliveredSales: counts.delivered,
    refundPercent,
    disputePercent,
  }
}

export const getSellerTrust = async (
  sellerId: string,
  rules: PayoutRules,
): Promise<SellerTrust> => {
  const sales = {
    sellerId,
    purchaseType: { $in: ['buy_now', 'auction_win'] },
    isGiveaway: { $ne: true },
    paymentStatus: { $in: ['paid', 'refunded'] },
  }
  const [delivered, total, refunded, disputed] = await Promise.all([
    // Only proven deliveries count, or a seller could mark their way to 500.
    Order.countDocuments({
      ...sales,
      paymentStatus: 'paid',
      $or: [
        { deliveryConfirmedBy: { $exists: true } },
        { 'shipment.trackingStatus': 'delivered' },
      ],
    }),
    Order.countDocuments(sales),
    Order.countDocuments({
      ...sales,
      $or: [{ paymentStatus: 'refunded' }, { refundedAmount: { $gt: 0 } }],
    }),
    DisputeRecord.countDocuments({
      sellerId,
      status: { $nin: ['won', 'warning_closed'] },
    }),
  ])
  return meetsTrustRules({ delivered, sales: total, refunded, disputed }, rules)
}

// ── When to pay ─────────────────────────────────────────────────────────────

const reached = (
  order: Partial<IOrder>,
  trigger: 'delivered' | 'in_transit' | 'immediate',
): boolean => {
  if (trigger === 'immediate' || order.deliveryConfirmedBy) return true
  return (
    trigger === 'in_transit' &&
    MOVING.includes(String(order.shipment?.trackingStatus || ''))
  )
}

export const isPayoutDue = async (order: Partial<IOrder>): Promise<boolean> => {
  if (!isSeparate(order) || order.paymentStatus !== 'paid') return false
  if (order.payoutBlockedReason || order.deliveryStatus === 'cancelled') return false

  const rules = await getPayoutRules()
  let due = reached(order, rules.releaseTrigger)
  if (!due && rules.trustedSellerEnabled && reached(order, rules.trustedReleaseTrigger)) {
    due = (await getSellerTrust(String(order.sellerId), rules)).trusted
  }
  if (!due) return false
  // The buyer has asked for their money back and AREIS has not decided yet.
  return !(await RefundRequest.exists({ orderId: order._id, status: 'pending' }))
}

// ── Paying ──────────────────────────────────────────────────────────────────

export type ReleaseResult = {
  status: 'transferred' | 'failed' | 'reversed' | 'skipped'
  amount?: number
  error?: string
}

/** Sends the seller's part now. Whether it is due is the caller's business. */
const releaseTransfer = async (
  orderId: string,
  releasedBy?: string,
): Promise<ReleaseResult> => {
  const now = new Date()
  const stale = new Date(now.getTime() - STALE_CLAIM_MS)
  const order = await Order.findOneAndUpdate(
    {
      _id: orderId,
      chargeModel: 'separate_transfers',
      paymentStatus: 'paid',
      payoutBlockedReason: { $in: [null, ''] },
      $and: [
        {
          $or: [
            { transferStatus: { $in: ['held', 'failed'] } },
            { transferStatus: 'pending', transferCheckedAt: { $lt: stale } },
          ],
        },
        { $or: [{ refundLockedAt: null }, { refundLockedAt: { $lt: stale } }] },
      ],
    },
    {
      $set: {
        transferStatus: 'pending',
        transferCheckedAt: now,
        ...(releasedBy && { payoutReleasedBy: releasedBy }),
      },
    },
    { new: false },
  ).lean()
  if (!order) return { status: 'skipped' }

  const finish = async (set: Partial<IOrder>): Promise<void> => {
    await Order.updateOne(
      { _id: orderId, transferStatus: 'pending' },
      { $set: { ...set, transferCheckedAt: new Date() }, $unset: { transferError: '' } },
    )
  }

  try {
    if (!order.stripeChargeId) throw new Error('This order has no Stripe charge on record.')
    const charge = await readCharge(order.stripeChargeId)

    // Stripe knows the real fee by now, and every refund, including one made in
    // the Stripe Dashboard.
    const corrected: Partial<IOrder> = {
      refundedAmount: (charge.amount_refunded || 0) / 100,
    }
    const entry = charge.balance_transaction
    if (order.stripeFeeEstimated && entry && typeof entry !== 'string') {
      const a = order.amountDetails
      const split = splitSale({
        itemCents: toCents(a.itemSubtotal),
        shippingCents: toCents(a.shipping),
        taxCents: toCents(a.taxes),
        platformFeeCents: toCents(a.platformFee || 0),
        stripeFeeCents: entry.fee,
      })
      corrected.stripeFeeAmount = entry.fee / 100
      corrected.stripeFeeEstimated = false
      corrected.sellerNetAmount = split.sellerNetCents / 100
    }
    const current = { ...order, ...corrected } as Partial<IOrder>
    const amount = sellerPayableCents(current)

    // Anything but a first try may already have gone through.
    const earlier =
      order.transferStatus === 'held' ? undefined : await findTransferFor(orderId, charge)
    if (!earlier && amount <= 0) {
      const gone = givenBackCents(current) >= toCents(order.amountDetails.totalPaid)
      await finish({
        ...corrected,
        transferStatus: gone ? 'reversed' : 'transferred',
        transferAmount: 0,
        transferredAt: new Date(),
      })
      return { status: gone ? 'reversed' : 'transferred', amount: 0 }
    }

    let transfer = earlier
    if (!transfer) {
      const destination = await findPayableConnectedAccount(String(order.sellerId))
      if (!destination) {
        throw new Error('The seller cannot receive payouts yet: their Stripe setup is not finished.')
      }
      transfer = await stripe.transfers.create(
        {
          amount,
          currency: 'usd',
          destination,
          // Works even while the buyer's payment is still settling.
          source_transaction: order.stripeChargeId,
          ...(charge.transfer_group && { transfer_group: charge.transfer_group }),
          metadata: { areisOrderId: orderId, purpose: 'seller_payout' },
        },
        {
          idempotencyKey: `order-transfer-${orderId}-${amount}-${order.transferAttempt || 0}`,
        },
      )
    }

    await finish({
      ...corrected,
      transferStatus: 'transferred',
      transferId: transfer.id,
      transferAmount: transfer.amount / 100,
      transferReversedAmount: (transfer.amount_reversed || 0) / 100,
      transferredAt: new Date(),
    })
    notifyUser(
      order.sellerId as any,
      'Payout sent',
      `$${(transfer.amount / 100).toFixed(2)} from one of your sales is on its way to your Stripe balance.`,
      NotificationType.ORDER_UPDATE,
      { orderId },
    )
    return { status: 'transferred', amount: transfer.amount / 100 }
  } catch (error: any) {
    const message = String(error?.message || 'Unknown error').slice(0, 500)
    console.error(`[SellerPayout] Order ${orderId} not paid out:`, message)
    await Order.updateOne(
      { _id: orderId, transferStatus: 'pending' },
      {
        $set: { transferStatus: 'failed', transferError: message, transferCheckedAt: new Date() },
        // A refused request needs a new key; an unanswered one must keep it.
        ...(isDefiniteRefusal(error) && { $inc: { transferAttempt: 1 } }),
      },
    )
    return { status: 'failed', error: message }
  }
}

/** Pays the seller if the order has got far enough. Safe to call any time. */
const releaseIfDue = async (orderId: string): Promise<ReleaseResult> => {
  const order = await Order.findById(orderId).lean()
  if (!order || !isSeparate(order as any)) return { status: 'skipped' }
  if (!['held', 'failed', 'pending'].includes(String(order.transferStatus))) {
    return { status: 'skipped' }
  }
  if (!(await isPayoutDue(order as any))) return { status: 'skipped' }
  return releaseTransfer(orderId)
}

/** One pass over orders still to be paid; the oldest-checked go first. */
const releaseDuePayouts = async (limit = 200): Promise<number> => {
  const rules = await getPayoutRules()
  const immediate =
    rules.trustedSellerEnabled && rules.trustedReleaseTrigger === 'immediate'
  const orders = await Order.find({
    chargeModel: 'separate_transfers',
    paymentStatus: 'paid',
    transferStatus: { $in: ['held', 'failed', 'pending'] },
    ...(!immediate && {
      $or: [
        { deliveryConfirmedBy: { $exists: true } },
        { 'shipment.trackingStatus': { $in: MOVING } },
      ],
    }),
  })
    .sort({ transferCheckedAt: 1 })
    .limit(limit)
    .select('_id')
    .lean()

  let paid = 0
  for (const { _id } of orders) {
    try {
      const result = await releaseIfDue(String(_id))
      if (result.status === 'transferred') paid++
      if (result.status === 'skipped') {
        // Move it to the back of the line. Never touch a claimed order's clock.
        await Order.updateOne(
          { _id, transferStatus: { $in: ['held', 'failed'] } },
          { $set: { transferCheckedAt: new Date() } },
        )
      }
    } catch (error: any) {
      console.error(`[SellerPayout] Check failed for ${_id}:`, error?.message)
    }
  }
  return paid
}

// ── Admin ───────────────────────────────────────────────────────────────────

/** An admin sends the money without waiting for proof of delivery. */
const releaseByAdmin = async (orderId: string, adminId: string): Promise<ReleaseResult> => {
  const order = await Order.findById(orderId).lean()
  if (!order) throw new ApiError(StatusCodes.NOT_FOUND, 'Order not found.')
  if (!isSeparate(order as any)) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'This sale was charged on the seller’s own Stripe account, so there is nothing to release.',
    )
  }
  if (order.transferStatus === 'transferred' || order.transferStatus === 'reversed') {
    throw new ApiError(StatusCodes.CONFLICT, `This payout is already ${order.transferStatus}.`)
  }
  if (order.payoutBlockedReason) {
    throw new ApiError(StatusCodes.CONFLICT, order.payoutBlockedReason)
  }
  const result = await releaseTransfer(orderId, adminId)
  if (result.status === 'skipped') {
    throw new ApiError(
      StatusCodes.CONFLICT,
      'This order is being paid or refunded right now. Try again in a few minutes.',
    )
  }
  if (result.status === 'failed') {
    throw new ApiError(StatusCodes.BAD_GATEWAY, `The payout did not go through: ${result.error}`)
  }
  return result
}

const listPayouts = async (query: Record<string, any>) => {
  const statuses = ['held', 'pending', 'transferred', 'reversed', 'failed']
  const orders = await Order.find({
    chargeModel: 'separate_transfers',
    transferStatus: statuses.includes(String(query.status))
      ? String(query.status)
      : { $in: ['held', 'pending', 'failed'] },
  })
    .sort({ createdAt: 1 })
    .limit(Math.min(200, Number(query.limit) || 100))
    .populate('sellerId', 'name fullName email')
    .populate('productId', 'title')
    .lean()
  return orders.map((o: any) => ({
    orderId: String(o._id),
    item: o.productId?.title || 'Item',
    seller: {
      id: String(o.sellerId?._id || ''),
      name: o.sellerId?.fullName || o.sellerId?.name || 'Seller',
      email: o.sellerId?.email,
    },
    totalPaid: o.amountDetails?.totalPaid || 0,
    itemPrice: o.amountDetails?.itemSubtotal || 0,
    shippingHeld: o.amountDetails?.shippingHeld || 0,
    tax: o.amountDetails?.taxes || 0,
    areisFee: o.amountDetails?.platformFee || 0,
    stripeFee: o.stripeFeeAmount || 0,
    refunded: givenBackCents(o) / 100,
    sellerNet: sellerPayableCents(o) / 100,
    transferStatus: o.transferStatus,
    transferError: o.transferError || null,
    blockedReason: o.payoutBlockedReason || null,
    deliveryStatus: o.deliveryStatus,
    deliveryConfirmedBy: o.deliveryConfirmedBy || null,
    createdAt: o.createdAt,
  }))
}

export const SellerPayoutServices = {
  releaseIfDue,
  releaseDuePayouts,
  releaseByAdmin,
  listPayouts,
}
