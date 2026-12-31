import { Schema, model } from 'mongoose'
import { IOrder } from './order.interface'

const OrderSchema = new Schema<IOrder>(
  {
    buyerId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    sellerId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    productId: {
      type: Schema.Types.ObjectId,
      ref: 'Product',
      required: true,
    },
    streamId: {
      type: Schema.Types.ObjectId,
      ref: 'LiveStream',
      index: true,
    },
    isGiveaway: {
      type: Boolean,
      default: false,
    },
    tradeOfferId: {
      type: Schema.Types.ObjectId,
      ref: 'TradeOffer',
    },
    purchaseType: {
      type: String,
      enum: ['auction_win', 'buy_now', 'trade_swap'],
      required: true,
    },
    amountDetails: {
      itemSubtotal: { type: Number, required: true, min: 0 },
      shipping: { type: Number, default: 0, min: 0 },
      taxes: { type: Number, default: 0, min: 0 },
      processingFee: { type: Number, default: 0, min: 0 },
      charityContribution: { type: Number, default: 0, min: 0 },
      totalPaid: { type: Number, required: true, min: 0 },
      // AREIS's cut (Stripe application fee) taken from this sale, in dollars.
      platformFee: { type: Number, default: 0, min: 0 },
      // Shipping the buyer paid that AREIS kept to buy the label with. It never
      // reached the seller, so it is not part of the seller's earnings.
      shippingHeld: { type: Number, default: 0, min: 0 },
    },
    paymentStatus: {
      type: String,
      enum: ['pending', 'paid', 'failed', 'refunded'],
      default: 'pending',
      index: true,
    },
    paymentIntentId: {
      type: String,
    },
    // Which Stripe account the charge lives on; refunds go back to the same
    // place. Unset for platform-side payments.
    stripeAccountId: {
      type: String,
    },
    // No value means `direct`. See order.interface for what each field holds.
    chargeModel: { type: String, enum: ['direct', 'separate_transfers'] },
    stripeChargeId: { type: String },
    stripeFeeAmount: { type: Number, min: 0 },
    stripeFeeEstimated: { type: Boolean },
    sellerNetAmount: { type: Number, min: 0 },
    refundedAmount: { type: Number, min: 0 },
    disputeLostAmount: { type: Number, min: 0 },
    transferId: { type: String },
    transferStatus: {
      type: String,
      enum: ['held', 'pending', 'transferred', 'reversed', 'failed'],
    },
    transferError: { type: String },
    transferAmount: { type: Number, min: 0 },
    transferReversedAmount: { type: Number, min: 0 },
    transferredAt: { type: Date },
    transferCheckedAt: { type: Date },
    transferAttempt: { type: Number },
    refundAttempt: { type: Number },
    refundLockedAt: { type: Date },
    payoutBlockedReason: { type: String },
    settledDisputeIds: { type: [String], default: undefined },
    deliveryConfirmedBy: { type: String, enum: ['carrier', 'buyer', 'admin'] },
    payoutReleasedBy: { type: String },
    shippingAddress: {
      street: { type: String, required: true },
      city: { type: String, required: true },
      state: { type: String, required: true },
      postalCode: { type: String, required: true },
      country: { type: String, required: true },
    },
    deliveryStatus: {
      type: String,
      enum: ['pending', 'shipped', 'delivered', 'cancelled'],
      default: 'pending',
      index: true,
    },
    // The seller must ship by this date. Past it, the order is cancelled and
    // the buyer refunded automatically (see orderShipDeadlineCron).
    shipByDate: {
      type: Date,
      index: true,
    },
    cancelReason: {
      type: String,
    },
    trackingDetails: {
      carrier: { type: String },
      trackingNumber: { type: String, index: true },
      estimatedDelivery: { type: Date },
      journeyUpdates: [
        {
          status: { type: String, required: true },
          description: { type: String, required: true },
          location: { type: String },
          timestamp: { type: Date, default: Date.now },
        },
      ],
    },
    shippingWeight: {
      type: Number,
      default: 0,
    },
    shippingLabelUrl: {
      type: String,
    },
    shippingService: {
      type: String,
    },
    bundledWithOrderId: {
      type: Schema.Types.ObjectId,
      ref: 'Order',
      index: true,
    },
    shipment: {
      provider: { type: String, enum: ['mock', 'easypost', 'shippo'] },
      shipmentId: { type: String },
      rateId: { type: String },
      carrier: { type: String },
      service: { type: String },
      labelCost: { type: Number },
      trackerId: { type: String },
      trackingStatus: { type: String },
      purchasedAt: { type: Date },
      refundedAt: { type: Date },
      test: { type: Boolean },
    },
    spinWheelPrize: {
      type: String,
    },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  },
)

OrderSchema.index({ streamId: 1, sellerId: 1, buyerId: 1, paymentStatus: 1, createdAt: 1 })

// Orders whose seller is still to be paid (sellerPayoutCron).
OrderSchema.index({ transferStatus: 1, transferCheckedAt: 1 }, { sparse: true })

// Performance Phase 2 (docs/PERFORMANCE_AUDIT.md section 6): additive, non-unique.
OrderSchema.index({ paymentIntentId: 1 }, { sparse: true }) // duplicate-order check on create (not unique yet)
OrderSchema.index({ buyerId: 1, createdAt: -1 }) // my orders / history (buyer)
OrderSchema.index({ sellerId: 1, createdAt: -1 }) // my sales / history (seller)

export const Order = model<IOrder>('Order', OrderSchema)
export default Order
