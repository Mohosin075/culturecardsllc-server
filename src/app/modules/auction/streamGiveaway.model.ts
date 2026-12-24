import { Schema, Types, model } from 'mongoose'

/**
 * A giveaway inside a live show. The host starts it, viewers press Join while
 * it is open, and the server draws one of them when its clock runs out.
 */
export type StreamGiveawayStatus =
  | 'running'
  | 'drawing'
  | 'completed'
  | 'no_entries'
  | 'cancelled'

export type IStreamGiveaway = {
  _id: Types.ObjectId
  streamId: Types.ObjectId
  sellerId: Types.ObjectId
  productId: Types.ObjectId
  title: string
  image?: string
  status: StreamGiveawayStatus
  durationSeconds: number
  endsAt: Date
  entrants: Types.ObjectId[]
  entryCount: number
  winnerId?: Types.ObjectId
  orderId?: Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

const StreamGiveawaySchema = new Schema<IStreamGiveaway>(
  {
    streamId: { type: Schema.Types.ObjectId, ref: 'LiveStream', required: true },
    sellerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    productId: { type: Schema.Types.ObjectId, ref: 'Product', required: true },
    title: { type: String, required: true, trim: true },
    image: { type: String },
    status: {
      type: String,
      enum: ['running', 'drawing', 'completed', 'no_entries', 'cancelled'],
      default: 'running',
    },
    durationSeconds: { type: Number, required: true },
    endsAt: { type: Date, required: true },
    // Not selected by default so status reads stay small.
    entrants: {
      type: [{ type: Schema.Types.ObjectId, ref: 'User' }],
      default: [],
      select: false,
    },
    entryCount: { type: Number, default: 0 },
    winnerId: { type: Schema.Types.ObjectId, ref: 'User' },
    orderId: { type: Schema.Types.ObjectId, ref: 'Order' },
  },
  { timestamps: true },
)

StreamGiveawaySchema.index({ status: 1, endsAt: 1 })
// One open giveaway per show, even if the host taps Start twice.
StreamGiveawaySchema.index(
  { streamId: 1 },
  { unique: true, partialFilterExpression: { status: 'running' }, name: 'one_running_per_stream' },
)

export const StreamGiveaway = model<IStreamGiveaway>('StreamGiveaway', StreamGiveawaySchema)
