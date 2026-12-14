import { Schema, model } from 'mongoose'

/**
 * What the website's home page shows above the fold: the hero, the
 * shop-by-category tiles and the row of trust badges. There is one document;
 * admins edit it from the dashboard and the site reads it on every visit.
 */

/** Built-in line icons the site can draw. An uploaded image wins over these. */
export const HOME_ICONS = [
  'fashion', 'jewelry', 'cards', 'electronics', 'sneakers', 'collectibles',
  'watch', 'coin', 'gamepad', 'book', 'home', 'sparkle',
  'shield', 'bolt', 'people', 'truck', 'star', 'tag',
] as const
export type HomeIcon = (typeof HOME_ICONS)[number]

export type IHomeTile = {
  label: string
  icon: HomeIcon
  imageUrl?: string
  /** Opens the marketplace filtered to this category. */
  categoryId?: string
  /** Used instead of the category when set (a path like /live, or a full URL). */
  link?: string
  enabled: boolean
}

export type IHomeTrust = { icon: HomeIcon; text: string }

export type IHomeContent = {
  key: 'home'
  hero: {
    titleLine1: string
    titleLine2: string
    subtitle: string
    ctaLabel: string
    ctaLink: string
    imageUrl?: string
  }
  tiles: IHomeTile[]
  trust: IHomeTrust[]
  updatedBy?: Schema.Types.ObjectId
}

const tileSchema = new Schema<IHomeTile>(
  {
    label: { type: String, required: true, trim: true, maxlength: 30 },
    icon: { type: String, enum: HOME_ICONS, default: 'sparkle' },
    imageUrl: { type: String, trim: true },
    categoryId: { type: String, trim: true },
    link: { type: String, trim: true },
    enabled: { type: Boolean, default: true },
  },
  { _id: false },
)

const trustSchema = new Schema<IHomeTrust>(
  {
    icon: { type: String, enum: HOME_ICONS, default: 'shield' },
    text: { type: String, required: true, trim: true, maxlength: 40 },
  },
  { _id: false },
)

const homeContentSchema = new Schema<IHomeContent>(
  {
    key: { type: String, enum: ['home'], default: 'home', unique: true },
    hero: {
      titleLine1: { type: String, trim: true, maxlength: 40 },
      titleLine2: { type: String, trim: true, maxlength: 40 },
      subtitle: { type: String, trim: true, maxlength: 160 },
      ctaLabel: { type: String, trim: true, maxlength: 40 },
      ctaLink: { type: String, trim: true, maxlength: 300 },
      imageUrl: { type: String, trim: true },
    },
    tiles: { type: [tileSchema], default: [] },
    trust: { type: [trustSchema], default: [] },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
)

export const HomeContent = model<IHomeContent>('HomeContent', homeContentSchema)
