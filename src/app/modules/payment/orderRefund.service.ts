import { StatusCodes } from 'http-status-codes'
import Stripe from 'stripe'
import stripe from '../../../config/stripe'
import ApiError from '../../../errors/ApiError'
import { IOrder } from '../order/order.interface'
import { Order } from '../order/order.model'
import { MarketplaceCharge } from './marketplaceCharge'
import { sellerShareAfterRefund, toCents } from './saleSplit'
import {
  STALE_CLAIM_MS,
  SellerPayoutServices,
  findTransferFor,
  isDefiniteRefusal,
  readCharge,
} from './sellerPayout.service'

/**
 * Gives a buyer their money back, whichever way the order was charged.
 *
 * - Charged on the seller's account (every older order): refunded there.
 * - Charged by AREIS: refunded from the AREIS balance. If the seller was not
 *   paid yet, they simply will not be (or will be paid less). If they were,
 *   their share is taken back from their Stripe balance first.
 *
 * Callers update the order's own payment and delivery status.
 */

export type RefundResult = {
  refundId?: string
  /** Dollars given back by this call. */
  amount: number
  stripeAccountId: string | null
  /** Nothing of the payment is left with AREIS or the seller. */
  isFull: boolean
}

type RefundOptions = {
  /** Dollars. Leave out to refund everything that is left. */
  amount?: number
  reason?: Stripe.RefundCreateParams.Reason
  /** Refund even if the seller's share cannot be taken back; AREIS pays it. */
  coverShortfall?: boolean
  /** Direct charges only: one key per decision. */
  idempotencyKey?: string
}

const refundDirectOrder = async (
  order: IOrder,
  options: RefundOptions,
): Promise<RefundResult> => {
  const total = Number(order.amountDetails?.totalPaid || 0)
  const isFull = options.amount === undefined || options.amount >= total - 0.005
  const stripeAccountId = await MarketplaceCharge.findChargeAccount({
    paymentIntentId: order.paymentIntentId as string,
    recordedAccountId: order.stripeAccountId,
    sellerId: ((order.sellerId as any)?._id ?? order.sellerId)?.toString(),
  })
  const refund = await MarketplaceCharge.refundMarketplacePayment({
    paymentIntentId: order.paymentIntentId as string,
    stripeAccountId,
    amount: options.amount,
    reason: options.reason,
    refundApplicationFee: isFull,
    idempotencyKey: options.idempotencyKey,
  })
  return {
    refundId: refund.id,
    amount: options.amount ?? total,
    stripeAccountId,
    isFull,
  }
}

/** Takes the order for a refund, so no payout or second refund can overlap. */
const claimForRefund = async (orderId: string, extra: Record<string, unknown> = {}) => {
  const now = new Date()
  const stale = new Date(now.getTime() - STALE_CLAIM_MS)
  const order = await Order.findOneAndUpdate(
    {
      _id: orderId,
      chargeModel: 'separate_transfers',
      ...extra,
      $and: [
        { $or: [{ refundLockedAt: null }, { refundLockedAt: { $lt: stale } }] },
        {
          $or: [
            { transferStatus: { $ne: 'pending' } },
            { transferCheckedAt: { $lt: stale } },
          ],
        },
      ],
    },
    { $set: { refundLockedAt: now } },
    { new: false },
  ).lean()
  return order as unknown as IOrder | null
}

/**
 * Brings what the seller holds down to their share after `givenBack` cents went
 * to the buyer. Returns the cents that could not be taken back.
 */
const recoverFromSeller = async (
  order: IOrder,
  charge: Stripe.Charge,
  givenBack: number,
  cover: boolean,
): Promise<{ sent: boolean; shortfall: number }> => {
  const orderId = String(order._id)
  let transferId = order.transferId
  let sent = toCents(order.transferAmount || 0)
  let reversed = toCents(order.transferReversedAmount || 0)
  if (!transferId && ['pending', 'failed'].includes(String(order.transferStatus))) {
    // An earlier payout may have gone through without being written down.
    const found = await findTransferFor(orderId, charge)
    if (found) {
      transferId = found.id
      sent = found.amount
      reversed = found.amount_reversed || 0
    }
  }
  if (!transferId) return { sent: false, shortfall: 0 }

  const mayKeep = sellerShareAfterRefund(
    toCents(order.sellerNetAmount || 0),
    toCents(order.amountDetails.totalPaid),
    givenBack,
  )
  const surplus = sent - reversed - mayKeep
  if (surplus > 0) {
    try {
      await stripe.transfers.createReversal(
        transferId,
        { amount: surplus, metadata: { areisOrderId: orderId } },
        {
          idempotencyKey: `order-reversal-${orderId}-${reversed}-${surplus}-${order.refundAttempt || 0}`,
        },
      )
      reversed += surplus
    } catch (error) {
      if (!cover || !isDefiniteRefusal(error)) throw error
      console.error(`[OrderRefund] AREIS covers ${surplus} cents on ${orderId}`)
      return { sent: true, shortfall: surplus }
    }
  }
  // Written down at once: a retry must not take it from the seller again.
  await Order.updateOne(
    { _id: orderId },
    {
      $set: {
        transferId,
        transferAmount: sent / 100,
        transferReversedAmount: reversed / 100,
      },
    },
  )
  return { sent: true, shortfall: 0 }
}

const statusAfter = (
  order: IOrder,
  recovered: { sent: boolean; shortfall: number },
  isFull: boolean,
): IOrder['transferStatus'] => {
  if (isFull && !recovered.shortfall) return 'reversed'
  if (recovered.sent) return 'transferred'
  return order.transferStatus === 'pending' ? 'held' : order.transferStatus
}

const shortfallNote = (cents: number) =>
  `AREIS covered $${(cents / 100).toFixed(2)} that could not be taken back from the seller.`

const refundPlatformOrder = async (
  orderId: string,
  options: RefundOptions,
): Promise<RefundResult> => {
  const order = await claimForRefund(orderId)
  if (!order) {
    throw new ApiError(
      StatusCodes.CONFLICT,
      'This order is being paid out or refunded right now. Try again in a few minutes.',
    )
  }

  try {
    if (!order.stripeChargeId) throw new Error('This order has no Stripe charge on record.')
    const charge = await readCharge(order.stripeChargeId)
    const total = toCents(order.amountDetails.totalPaid)
    const lost = toCents(order.disputeLostAmount || 0)
    const recorded = toCents(order.refundedAmount || 0)
    const already = charge.amount_refunded || 0
    const left = Math.max(0, total - lost - already)

    // Stripe shows a refund we never wrote down: an earlier try that was cut
    // short. Finish that one instead of paying the buyer twice.
    const asked = options.amount === undefined ? undefined : toCents(options.amount)
    const wasCutShort = already > recorded && (asked === undefined ? left === 0 : already - recorded === asked)
    const cents = wasCutShort ? 0 : asked ?? left
    if (cents > left) {
      throw new ApiError(
        StatusCodes.BAD_REQUEST,
        `Only $${(left / 100).toFixed(2)} of this order is left to refund.`,
      )
    }
    const refundedAfter = already + cents
    const isFull = refundedAfter + lost >= total

    const recovered = await recoverFromSeller(
      order,
      charge,
      refundedAfter + lost,
      Boolean(options.coverShortfall),
    )

    let refundId: string | undefined
    if (cents > 0) {
      const refund = await stripe.refunds.create(
        {
          charge: order.stripeChargeId,
          amount: cents,
          ...(options.reason && { reason: options.reason }),
          metadata: { areisOrderId: orderId },
        },
        {
          idempotencyKey: `order-refund-${orderId}-${already}-${cents}-${order.refundAttempt || 0}`,
        },
      )
      if (refund.status === 'failed' || refund.status === 'canceled') {
        throw new Error(`Stripe could not refund this payment (${refund.failure_reason || refund.status}).`)
      }
      refundId = refund.id
    }

    await Order.updateOne(
      { _id: orderId },
      {
        $set: {
          refundedAmount: refundedAfter / 100,
          transferStatus: statusAfter(order, recovered, isFull),
          transferCheckedAt: new Date(),
          ...(recovered.shortfall && { transferError: shortfallNote(recovered.shortfall) }),
        },
        $unset: { refundLockedAt: '', ...(!recovered.shortfall && { transferError: '' }) },
      },
    )
    return {
      refundId,
      amount: (wasCutShort ? already - recorded : cents) / 100,
      stripeAccountId: null,
      isFull,
    }
  } catch (error: any) {
    await Order.updateOne(
      { _id: orderId },
      {
        $set: { transferError: `Refund: ${String(error?.message || error).slice(0, 480)}` },
        $unset: { refundLockedAt: '' },
        ...(isDefiniteRefusal(error) && { $inc: { refundAttempt: 1 } }),
      },
    )
    throw error
  }
}

const refundOrder = async (
  order: IOrder,
  options: RefundOptions = {},
): Promise<RefundResult> =>
  order.chargeModel === 'separate_transfers'
    ? refundPlatformOrder(String(order._id), options)
    : refundDirectOrder(order, options)

/**
 * A chargeback on an AREIS-charged order. Stripe has already taken the money
 * from AREIS, so the payout stops while it is open, and the seller's share is
 * taken back if it is lost.
 */
const applyDispute = async (orderId: string, dispute: Stripe.Dispute): Promise<void> => {
  const isOver = ['won', 'lost', 'warning_closed'].includes(dispute.status)
  if (!isOver) {
    await Order.updateOne(
      { _id: orderId, settledDisputeIds: { $ne: dispute.id } },
      { $set: { payoutBlockedReason: 'The buyer’s bank opened a dispute on this payment.' } },
    )
    return
  }

  if (dispute.status !== 'lost') {
    await Order.updateOne(
      { _id: orderId },
      { $unset: { payoutBlockedReason: '' }, $addToSet: { settledDisputeIds: dispute.id } },
    )
    await SellerPayoutServices.releaseIfDue(orderId)
    return
  }

  const order = await claimForRefund(orderId, { settledDisputeIds: { $ne: dispute.id } })
  if (!order) {
    if (await Order.exists({ _id: orderId, settledDisputeIds: dispute.id })) return
    // Stripe sends the event again when the webhook fails.
    throw new Error(`Order ${orderId} is busy; dispute ${dispute.id} was not settled.`)
  }
  try {
    const charge = await readCharge(order.stripeChargeId as string)
    const total = toCents(order.amountDetails.totalPaid)
    const lost = toCents(order.disputeLostAmount || 0) + dispute.amount
    const givenBack = Math.min(total, (charge.amount_refunded || 0) + lost)
    const isFull = givenBack >= total
    // The bank has decided; AREIS is out of the money whether or not the
    // seller can still pay it back.
    const recovered = await recoverFromSeller(order, charge, givenBack, true)
    await Order.updateOne(
      { _id: orderId },
      {
        $set: {
          disputeLostAmount: lost / 100,
          transferStatus: statusAfter(order, recovered, isFull),
          ...(recovered.shortfall && { transferError: shortfallNote(recovered.shortfall) }),
        },
        $addToSet: { settledDisputeIds: dispute.id },
        $unset: { refundLockedAt: '', payoutBlockedReason: '' },
      },
    )
  } catch (error) {
    await Order.updateOne({ _id: orderId }, { $unset: { refundLockedAt: '' } })
    throw error
  }
}

export const OrderRefundServices = { refundOrder, applyDispute }
