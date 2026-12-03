import { Schema, model } from 'mongoose'
import { IPayment, PaymentModel } from './payment.interface'

const paymentSchema = new Schema<IPayment, PaymentModel>(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    bookingId: {
      type: Schema.Types.ObjectId,
      ref: 'Booking',
    },
    orderId: {
      type: Schema.Types.ObjectId,
      ref: 'Order',
    },
    tradeOfferId: {
      type: Schema.Types.ObjectId,
      ref: 'TradeOffer',
    },
    userEmail: {
      type: String,
      required: true,
    },

    amount: {
      type: Number,
      required: true,
      min: 0,
    },
    currency: {
      type: String,
      default: 'EUR',
    },
    paymentMethod: {
      type: String,
      enum: ['stripe'],
      required: true,
      default: 'stripe',
    },
    paymentIntentId: {
      type: String,
      required: true,
      // This now stores the CHECKOUT SESSION ID, not payment intent ID
    },
    status: {
      type: String,
      enum: ['pending', 'succeeded', 'failed', 'refunded'],
      default: 'pending',
    },
    refundAmount: {
      type: Number,
      min: 0,
    },
    refundReason: {
      type: String,
    },
    metadata: {
      type: Schema.Types.Mixed,
    },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  },
)

paymentSchema.index({ userId: 1 })
paymentSchema.index({ paymentIntentId: 1 })

// Performance Phase 2 (docs/PERFORMANCE_AUDIT.md section 6): additive, non-unique.
paymentSchema.index({ orderId: 1 }) // order history $or
paymentSchema.index({ 'metadata.checkoutSessionId': 1 }, { sparse: true }) // checkout webhook $or

export const Payment = model<IPayment, PaymentModel>('Payment', paymentSchema)
