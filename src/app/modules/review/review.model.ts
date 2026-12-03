import { Schema, model } from 'mongoose'
import { IReview, ReviewModel } from './review.interface'

const reviewSchema = new Schema<IReview, ReviewModel>(
  {
    // One of orderId or tradeOfferId is required at the service/validation layer
    orderId: { type: Schema.Types.ObjectId, ref: 'Order' },
    tradeOfferId: { type: Schema.Types.ObjectId, ref: 'TradeOffer' },
    reviewer: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      populate: { path: 'reviewer', select: 'name lastName fullName profile' },
    },
    reviewee: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      populate: { path: 'reviewee', select: 'name lastName fullName profile' },
    },
    rating: { type: Number, required: true, min: 1, max: 5 },
    review: { type: String, required: true, trim: true },
  },
  {
    timestamps: true,
  },
)

// Performance Phase 2 (docs/PERFORMANCE_AUDIT.md section 6): additive, non-unique.
reviewSchema.index({ reviewee: 1, createdAt: -1 }) // a seller's reviews and rating
reviewSchema.index({ reviewer: 1 }) // "already reviewed?" check
reviewSchema.index({ orderId: 1 })
reviewSchema.index({ tradeOfferId: 1 })

export const Review = model<IReview, ReviewModel>('Review', reviewSchema)
