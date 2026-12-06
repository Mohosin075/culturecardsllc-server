import { Model, Types } from 'mongoose'

export enum FavouriteType {
  SERVICE = 'service',
  PROVIDER = ' ',
  /** A marketplace listing the user saved. */
  PRODUCT = 'product',
}

export type IFavourite = {
  _id: Types.ObjectId
  user: Types.ObjectId
  favouriteType: FavouriteType
  service?: Types.ObjectId
  provider?: Types.ObjectId
  product?: Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

export type FavouriteModel = Model<IFavourite, Record<string, never>>
