import { Model, Types } from 'mongoose'

export type ITip = {
  _id: Types.ObjectId
  streamId: Types.ObjectId
  senderId: Types.ObjectId
  sellerId: Types.ObjectId
  amount: number
  processingFee: number
  platformFee: number
  totalCharged: number
  sellerNetAmount: number
  currency: string
  paymentIntentId: string
  /** Seller's connected account the tip was charged on (direct charge). */
  stripeAccountId?: string
  status: 'pending' | 'succeeded' | 'failed'
  senderName: string
  senderImage?: string
  message?: string
  createdAt: Date
  updatedAt: Date
}

export type TipModel = Model<ITip>
