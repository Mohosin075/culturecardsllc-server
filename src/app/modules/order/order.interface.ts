import { Schema, Document } from 'mongoose'

export type IPurchaseType = 'auction_win' | 'buy_now' | 'trade_swap'

/**
 * `direct`: charged on the seller's Stripe account (every order before the
 * AREIS-charged flow, and orders with no value). `separate_transfers`: charged
 * by AREIS, which sends the seller their part later.
 */
export type IChargeModel = 'direct' | 'separate_transfers'

/**
 * Where the seller's part of an AREIS-charged order is.
 * held → pending (being sent) → transferred. `failed` is retried. `reversed`
 * means the buyer got everything back, so nothing is owed any more.
 */
export type ITransferStatus =
  | 'held'
  | 'pending'
  | 'transferred'
  | 'reversed'
  | 'failed'

export type IDeliveryStatus = 'pending' | 'shipped' | 'delivered' | 'cancelled'

export type IJourneyUpdate = {
  status: string
  description: string
  location?: string
  timestamp: Date
}

export type IOrderShipment = {
  provider: 'mock' | 'easypost' | 'shippo'
  shipmentId: string
  rateId: string
  carrier: string
  service: string
  /** Dollars AREIS paid for the label. */
  labelCost: number
  trackerId?: string
  /** Last status the carrier reported. */
  trackingStatus?: string
  purchasedAt: Date
  /** Set when an unused label was voided. */
  refundedAt?: Date
  /** Bought in test mode: printable, but not real postage. */
  test?: boolean
}

export type IOrder = {
  buyerId: Schema.Types.ObjectId
  sellerId: Schema.Types.ObjectId
  productId: Schema.Types.ObjectId
  streamId?: Schema.Types.ObjectId
  isGiveaway?: boolean
  tradeOfferId?: Schema.Types.ObjectId
  purchaseType: IPurchaseType
  amountDetails: {
    itemSubtotal: number
    shipping: number
    taxes: number
    processingFee: number
    charityContribution: number
    totalPaid: number
    platformFee?: number
    /** Part of `shipping` that AREIS kept to buy the label with, in dollars. */
    shippingHeld?: number
  }
  paymentStatus: 'pending' | 'paid' | 'failed' | 'refunded'
  paymentIntentId?: string
  /**
   * The connected account the charge was made on. Absent for platform-side
   * payments (pre-Connect orders, giveaways). Refunds must be issued on the
   * same account the charge lives on.
   */
  stripeAccountId?: string
  chargeModel?: IChargeModel
  /** The fields below are only set on `separate_transfers` orders. */
  stripeChargeId?: string
  /** Stripe's processing fee on the whole payment, in dollars. */
  stripeFeeAmount?: number
  /** True until Stripe reports the real fee. */
  stripeFeeEstimated?: boolean
  /** The seller's part at the time of sale, in dollars, before any refund. */
  sellerNetAmount?: number
  /** Dollars of this order refunded to the buyer. */
  refundedAmount?: number
  /** Dollars the buyer's bank took back from AREIS in lost disputes. */
  disputeLostAmount?: number
  transferId?: string
  transferStatus?: ITransferStatus
  transferError?: string
  /** Dollars sent to the seller, and dollars taken back afterwards. */
  transferAmount?: number
  transferReversedAmount?: number
  transferredAt?: Date
  /** Last time the transfer state changed or was looked at. */
  transferCheckedAt?: Date
  /** Goes up when Stripe refuses, so a retry is a new request to Stripe. */
  transferAttempt?: number
  refundAttempt?: number
  /** Set while a refund is running, so no transfer can start in the middle. */
  refundLockedAt?: Date
  /** An open dispute stops the payout. */
  payoutBlockedReason?: string
  /** Disputes already settled against the seller's part. */
  settledDisputeIds?: string[]
  /** Who proved delivery. The seller saying so is not proof. */
  deliveryConfirmedBy?: 'carrier' | 'buyer' | 'admin'
  /** The admin who sent the money by hand. */
  payoutReleasedBy?: string
  shippingAddress: {
    street: string
    city: string
    state: string
    postalCode: string
    country: string
  }
  deliveryStatus: IDeliveryStatus
  /** Deadline for the seller to ship; past it the order auto-cancels. */
  shipByDate?: Date
  cancelReason?: string
  trackingDetails: {
    carrier?: string
    trackingNumber?: string
    estimatedDelivery?: Date
    journeyUpdates: IJourneyUpdate[]
  }
  shippingWeight?: number
  shippingLabelUrl?: string
  /** USPS service the buyer paid for at checkout, e.g. "GroundAdvantage". */
  shippingService?: string
  /**
   * Set on auction wins that ship in the same package as an earlier order
   * (same buyer, same seller, within 12 hours). The label is bought on that
   * main order and shared with every order bundled into it.
   */
  bundledWithOrderId?: Schema.Types.ObjectId
  /**
   * The carrier shipment behind the label. Absent until the seller buys a
   * label through the shipping provider; older orders only ever had the mock
   * label in shippingLabelUrl.
   */
  shipment?: IOrderShipment
  spinWheelPrize?: string
  createdAt: Date
  updatedAt: Date
} & Document
