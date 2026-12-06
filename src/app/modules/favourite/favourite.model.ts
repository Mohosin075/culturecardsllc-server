import { Schema, model } from 'mongoose'
import {
  FavouriteModel,
  FavouriteType,
  IFavourite,
} from './favourite.interface'

const favouriteSchema = new Schema<IFavourite, FavouriteModel>(
  {
    user: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    favouriteType: {
      type: String,
      enum: Object.values(FavouriteType),
      required: true,
    },
    service: {
      type: Schema.Types.ObjectId,
      ref: 'Service',
    },
    provider: {
      type: Schema.Types.ObjectId,
      ref: 'User',
    },
    product: {
      type: Schema.Types.ObjectId,
      ref: 'Product',
    },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  },
)

// One favourite per user and target. All three are partial, not sparse: a
// compound sparse index still indexes every favourite (they all have `user`),
// so a sparse { user, service } index let each user save only ONE product.
favouriteSchema.index(
  { user: 1, service: 1 },
  { unique: true, partialFilterExpression: { service: { $exists: true } } },
)
favouriteSchema.index(
  { user: 1, provider: 1 },
  { unique: true, partialFilterExpression: { provider: { $exists: true } } },
)
favouriteSchema.index(
  { user: 1, product: 1 },
  { unique: true, partialFilterExpression: { product: { $exists: true } } },
)

export const Favourite = model<IFavourite, FavouriteModel>(
  'Favourite',
  favouriteSchema,
)

/**
 * Replaces the old sparse { user, service } and { user, provider } indexes
 * with the partial ones above. Mongo keeps an index once it exists, so the
 * old ones (which refuse a user's second saved product) must be dropped once.
 * Only touches the favourites collection's indexes, never its documents.
 */
export const repairFavouriteIndexes = async () => {
  const indexes = await Favourite.collection.indexes().catch(() => [])
  let dropped = false
  for (const index of indexes) {
    if (
      (index.name === 'user_1_service_1' || index.name === 'user_1_provider_1') &&
      index.sparse &&
      !index.partialFilterExpression
    ) {
      await Favourite.collection.dropIndex(index.name as string)
      dropped = true
    }
  }
  if (dropped) await Favourite.createIndexes()
  return dropped
}
