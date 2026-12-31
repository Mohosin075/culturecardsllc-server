import { StatusCodes } from 'http-status-codes'
import { JwtPayload } from 'jsonwebtoken'
import { Types } from 'mongoose'
import Stripe from 'stripe'
import ApiError from '../../../errors/ApiError'
import { Order } from '../order/order.model'
import { OrderRefundServices } from '../payment/orderRefund.service'
import { SellerPayoutServices } from '../payment/sellerPayout.service'
import { Payment } from '../payment/payment.model'
import { Product } from '../product/product.model'
import { DisputeRecord, RefundRequest } from './refund.model'
import { IRefundReason, IRefundRequest } from './refund.interface'
import { NotificationType } from '../notification/notification.interface'
import { notifyUser } from '../notification/notify'

/** Stripe only accepts its own small set of reason codes. */
const toStripeReason = (
  reason: IRefundReason,
): Stripe.RefundCreateParams.Reason => {
  switch (reason) {
    case 'other':
      return 'requested_by_customer'
    default:
      return 'requested_by_customer'
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Buyer side
// ────────────────────────────────────────────────────────────────────────────

const createRefundRequest = async (
  user: JwtPayload,
  payload: {
    orderId: string
    reason: IRefundReason
    details?: string
    evidenceUrls?: string[]
    requestedAmount?: number
  },
): Promise<IRefundRequest> => {
  if (!Types.ObjectId.isValid(payload.orderId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Invalid order id.')
  }

  const order = await Order.findById(payload.orderId)
  if (!order) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Order not found.')
  }

  if (order.buyerId.toString() !== user.userId.toString()) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      'You can only request a refund for your own order.',
    )
  }

  if (order.paymentStatus !== 'paid') {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      order.paymentStatus === 'refunded'
        ? 'This order has already been refunded.'
        : 'This order has not been paid, so there is nothing to refund.',
    )
  }

  const existing = await RefundRequest.findOne({
    orderId: order._id,
    status: 'pending',
  })
  if (existing) {
    throw new ApiError(
      StatusCodes.CONFLICT,
      'A refund request for this order is already being reviewed.',
    )
  }

  const orderTotal = Number(order.amountDetails?.totalPaid || 0)
  const requested = Number(payload.requestedAmount ?? orderTotal)

  if (requested <= 0 || requested > orderTotal + 0.005) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `Refund amount must be between $0 and the order total of $${orderTotal.toFixed(2)}.`,
    )
  }

  const request = await RefundRequest.create({
    orderId: order._id,
    buyerId: order.buyerId,
    sellerId: order.sellerId,
    reason: payload.reason,
    details: payload.details,
    evidenceUrls: payload.evidenceUrls || [],
    requestedAmount: requested,
    status: 'pending',
  })

  notifyUser(
    order.sellerId,
    'Refund requested',
    `A buyer asked for a $${requested.toFixed(2)} refund on one of your orders. AREIS will review it.`,
    NotificationType.REFUND_UPDATE,
    { orderId: String(order._id), refundRequestId: request._id.toString(), status: 'pending' },
  )
  return request
}

/** The buyer's own requests, newest first. */
const getMyRefundRequests = async (
  user: JwtPayload,
): Promise<IRefundRequest[]> =>
  RefundRequest.find({ buyerId: user.userId })
    .populate('orderId', 'amountDetails deliveryStatus productId')
    .sort({ createdAt: -1 })

/** A seller sees refunds raised against their own sales. */
const getRefundRequestsForSeller = async (
  user: JwtPayload,
): Promise<IRefundRequest[]> =>
  RefundRequest.find({ sellerId: user.userId })
    .populate('orderId', 'amountDetails deliveryStatus productId')
    .populate('buyerId', 'name fullName email profile')
    .sort({ createdAt: -1 })

// ────────────────────────────────────────────────────────────────────────────
// Admin side
// ────────────────────────────────────────────────────────────────────────────

const listRefundRequestsForAdmin = async (
  query: Record<string, any>,
): Promise<any[]> => {
  const filter: Record<string, any> = {}
  if (query.status) filter.status = query.status

  const requests = await RefundRequest.find(filter)
    .populate('buyerId', 'name fullName email profile')
    .populate('sellerId', 'name fullName email profile')
    .populate('orderId', 'amountDetails deliveryStatus paymentIntentId')
    .sort({ createdAt: -1 })
    .limit(Number(query.limit) || 100)

  return requests.map((r: any) => ({
    id: r._id.toString(),
    orderId: r.orderId?._id?.toString() || r.orderId?.toString(),
    buyer: {
      id: r.buyerId?._id?.toString(),
      name: r.buyerId?.fullName || r.buyerId?.name || 'Buyer',
      email: r.buyerId?.email,
    },
    seller: {
      id: r.sellerId?._id?.toString(),
      name: r.sellerId?.fullName || r.sellerId?.name || 'Seller',
      email: r.sellerId?.email,
    },
    reason: r.reason,
    details: r.details,
    evidenceUrls: r.evidenceUrls || [],
    requestedAmount: r.requestedAmount,
    orderTotal: r.orderId?.amountDetails?.totalPaid ?? null,
    deliveryStatus: r.orderId?.deliveryStatus ?? null,
    status: r.status,
    decisionNote: r.decisionNote,
    refundedAmount: r.refundedAmount,
    reviewedAt: r.reviewedAt,
    createdAt: r.createdAt,
  }))
}

/** An undecided request holds the seller's payout; look again once it is decided. */
const recheckPayout = (orderId: unknown): void => {
  SellerPayoutServices.releaseIfDue(String(orderId)).catch(err =>
    console.error(`Payout check failed for order ${orderId}:`, err?.message),
  )
}

/**
 * Approve a refund: reverse the charge on whichever account it was made on.
 *
 * Charged on the seller's account: the money comes out of the seller's balance,
 * and AREIS's fee is handed back too on a full refund (kept on a partial one).
 * Charged by AREIS: the buyer is refunded by AREIS, and the seller's payout is
 * cancelled, reduced or taken back to match.
 *
 * A request Stripe refused can be approved again. `coverShortfall` refunds the
 * buyer even when the seller's balance is too low to take their share back.
 */
const approveRefundRequest = async (
  requestId: string,
  adminId: string,
  options: { amount?: number; note?: string; coverShortfall?: boolean } = {},
): Promise<IRefundRequest> => {
  const request = await RefundRequest.findById(requestId)
  if (!request) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Refund request not found.')
  }
  if (request.status !== 'pending' && request.status !== 'failed') {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `This request has already been ${request.status}.`,
    )
  }

  const order = await Order.findById(request.orderId)
  if (!order?.paymentIntentId) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'This order has no payment on record, so it cannot be refunded.',
    )
  }

  const orderTotal = Number(order.amountDetails?.totalPaid || 0)
  const amount = Number(options.amount ?? request.requestedAmount)

  if (amount <= 0 || amount > orderTotal + 0.005) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `Refund amount must be between $0 and the order total of $${orderTotal.toFixed(2)}.`,
    )
  }

  let isFullRefund = false
  try {
    const refund = await OrderRefundServices.refundOrder(order, {
      amount,
      reason: toStripeReason(request.reason),
      coverShortfall: options.coverShortfall,
      // The same decision sent twice refunds once; a new try after a refusal
      // is a new decision.
      idempotencyKey: `refund-request-${request._id}-${request.reviewedAt?.getTime() || 0}`,
    })

    isFullRefund = refund.isFull
    request.refundId = refund.refundId
    request.refundedAmount = amount
    request.stripeAccountId = refund.stripeAccountId || undefined
    request.status = 'approved'
  } catch (error: any) {
    // Nothing was tried (order busy, amount too high): leave the request open.
    if (error instanceof ApiError) throw error
    // Record the failure instead of leaving the request stuck as pending,
    // so an admin can see why and retry.
    request.status = 'failed'
    request.decisionNote = `Stripe refused the refund: ${error?.message || 'unknown error'}`
    request.reviewedBy = new Types.ObjectId(adminId)
    request.reviewedAt = new Date()
    await request.save()

    throw new ApiError(
      StatusCodes.BAD_GATEWAY,
      `Could not refund this order: ${error?.message}. The request has been marked failed.`,
    )
  }

  if (options.note) request.decisionNote = options.note
  request.reviewedBy = new Types.ObjectId(adminId)
  request.reviewedAt = new Date()
  await request.save()

  // Keep the order and the payment record in step with the money.
  order.paymentStatus = isFullRefund ? 'refunded' : order.paymentStatus
  if (isFullRefund && order.deliveryStatus !== 'delivered') {
    order.deliveryStatus = 'cancelled'
    order.cancelReason = 'Refunded by AREIS'
  }
  await order.save()

  await Payment.updateOne(
    { paymentIntentId: order.paymentIntentId },
    {
      $set: {
        status: isFullRefund ? 'refunded' : 'succeeded',
        refundAmount: amount,
        refundReason: request.reason,
      },
    },
  )
  recheckPayout(order._id)

  // A fully refunded item goes back on sale.
  if (isFullRefund && order.productId) {
    await Product.updateOne(
      { _id: (order.productId as any)?._id ?? order.productId },
      { $inc: { stock: 1 }, $set: { status: 'active' } },
    ).catch(() => undefined)
  }

  const meta = { orderId: String(order._id), refundRequestId: request._id.toString(), status: 'approved' }
  notifyUser(
    request.buyerId,
    'Refund approved',
    `$${amount.toFixed(2)} is on its way back to your card. It can take 5 to 10 business days to show.`,
    NotificationType.REFUND_UPDATE,
    meta,
  )
  notifyUser(
    request.sellerId,
    'Order refunded',
    `AREIS refunded $${amount.toFixed(2)} to the buyer of one of your orders.`,
    NotificationType.REFUND_UPDATE,
    meta,
  )
  return request
}

const rejectRefundRequest = async (
  requestId: string,
  adminId: string,
  note?: string,
): Promise<IRefundRequest> => {
  const request = await RefundRequest.findById(requestId)
  if (!request) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Refund request not found.')
  }
  if (request.status !== 'pending') {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `This request has already been ${request.status}.`,
    )
  }

  request.status = 'rejected'
  request.decisionNote = note
  request.reviewedBy = new Types.ObjectId(adminId)
  request.reviewedAt = new Date()
  await request.save()
  recheckPayout(request.orderId)

  notifyUser(
    request.buyerId,
    'Refund request declined',
    note ? `Your refund request was declined: ${note}` : 'Your refund request was declined.',
    NotificationType.REFUND_UPDATE,
    { orderId: request.orderId?.toString(), refundRequestId: request._id.toString(), status: 'rejected' },
  )
  return request
}

// ────────────────────────────────────────────────────────────────────────────
// Disputes (chargebacks)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Mirror a Stripe dispute locally.
 *
 * On direct charges the dispute is raised against the seller's connected
 * account and Stripe takes the money from their balance, so AREIS is
 * recording rather than paying. `stripeAccountId` comes from the webhook
 * event's `account` field. On sales AREIS charged there is no such account,
 * and the seller's payout follows the outcome of the dispute.
 */
const recordDisputeFromWebhook = async (
  dispute: Stripe.Dispute,
  stripeAccountId?: string,
): Promise<void> => {
  const paymentIntentId =
    typeof dispute.payment_intent === 'string'
      ? dispute.payment_intent
      : dispute.payment_intent?.id

  const order = paymentIntentId
    ? await Order.findOne({ paymentIntentId })
    : null

  const isClosed = ['won', 'lost', 'warning_closed'].includes(dispute.status)
  const isNew = !(await DisputeRecord.exists({ stripeDisputeId: dispute.id }))

  await DisputeRecord.findOneAndUpdate(
    { stripeDisputeId: dispute.id },
    {
      $set: {
        stripeChargeId:
          typeof dispute.charge === 'string'
            ? dispute.charge
            : dispute.charge?.id,
        paymentIntentId,
        stripeAccountId,
        orderId: order?._id,
        sellerId: order?.sellerId,
        buyerId: order?.buyerId,
        amount: dispute.amount / 100,
        currency: dispute.currency,
        reason: dispute.reason,
        status: dispute.status,
        evidenceDueBy: dispute.evidence_details?.due_by
          ? new Date(dispute.evidence_details.due_by * 1000)
          : undefined,
        closedAt: isClosed ? new Date() : undefined,
      },
    },
    { upsert: true, new: true },
  )

  const chargedByAreis = order?.chargeModel === 'separate_transfers'
  if (order && chargedByAreis) {
    await OrderRefundServices.applyDispute(String(order._id), dispute)
  }

  if (isNew && order?.sellerId) {
    notifyUser(
      order.sellerId,
      'A buyer disputed a payment',
      `The buyer's bank opened a $${(dispute.amount / 100).toFixed(2)} dispute on one of your orders. ${
        chargedByAreis
          ? 'AREIS will answer it. Your payout for this order waits until it is settled.'
          : 'Check your Stripe dashboard to respond.'
      }`,
      NotificationType.DISPUTE,
      { orderId: String(order._id) },
    )
  }
}

const listDisputesForAdmin = async (
  query: Record<string, any>,
): Promise<any[]> => {
  const filter: Record<string, any> = {}
  if (query.status) filter.status = query.status

  const disputes = await DisputeRecord.find(filter)
    .populate('sellerId', 'name fullName email')
    .populate('buyerId', 'name fullName email')
    .sort({ createdAt: -1 })
    .limit(Number(query.limit) || 100)

  return disputes.map((d: any) => ({
    id: d._id.toString(),
    stripeDisputeId: d.stripeDisputeId,
    orderId: d.orderId?.toString(),
    seller: d.sellerId
      ? {
          id: d.sellerId._id?.toString(),
          name: d.sellerId.fullName || d.sellerId.name,
          email: d.sellerId.email,
        }
      : null,
    buyer: d.buyerId
      ? {
          id: d.buyerId._id?.toString(),
          name: d.buyerId.fullName || d.buyerId.name,
        }
      : null,
    amount: d.amount,
    currency: (d.currency || 'usd').toUpperCase(),
    reason: d.reason,
    status: d.status,
    evidenceDueBy: d.evidenceDueBy,
    // On direct charges the seller's balance is hit, not the platform's.
    liability: d.stripeAccountId ? 'seller' : 'platform',
    createdAt: d.createdAt,
  }))
}

/** A seller's own chargebacks, for their dashboard. */
const getDisputesForSeller = async (user: JwtPayload): Promise<any[]> =>
  DisputeRecord.find({ sellerId: user.userId }).sort({ createdAt: -1 })

export const RefundServices = {
  createRefundRequest,
  getMyRefundRequests,
  getRefundRequestsForSeller,
  listRefundRequestsForAdmin,
  approveRefundRequest,
  rejectRefundRequest,
  recordDisputeFromWebhook,
  listDisputesForAdmin,
  getDisputesForSeller,
}
