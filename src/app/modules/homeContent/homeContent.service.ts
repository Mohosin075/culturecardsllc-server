import { HomeContent, IHomeContent } from './homeContent.model'

/** What the site shows until an admin saves something of their own. */
export const HOME_DEFAULTS: Omit<IHomeContent, 'key' | 'updatedBy'> = {
  hero: {
    titleLine1: 'Discover.',
    titleLine2: 'Buy. Sell. Trade.',
    subtitle: 'The ultimate marketplace for everything you love.',
    ctaLabel: 'Explore the Marketplace',
    ctaLink: '/marketplace',
    imageUrl: '',
  },
  tiles: [
    { label: 'Fashion', icon: 'fashion', enabled: true },
    { label: 'Jewelry', icon: 'jewelry', enabled: true },
    { label: 'Cards', icon: 'cards', enabled: true },
    { label: 'Electronics', icon: 'electronics', enabled: true },
    { label: 'Sneakers', icon: 'sneakers', enabled: true },
    { label: 'Collectibles', icon: 'collectibles', enabled: true },
  ],
  trust: [
    { icon: 'shield', text: 'Authenticated Items' },
    { icon: 'bolt', text: 'Secure Checkout' },
    { icon: 'people', text: 'Trusted Community' },
  ],
}

const shape = (doc: any) => ({
  hero: { ...HOME_DEFAULTS.hero, ...(doc?.hero ?? {}) },
  tiles: doc?.tiles?.length ? doc.tiles : HOME_DEFAULTS.tiles,
  trust: doc?.trust?.length ? doc.trust : HOME_DEFAULTS.trust,
  updatedAt: doc?.updatedAt ?? null,
  isDefault: !doc,
})

const getHomeContent = async () => {
  const doc = await HomeContent.findOne({ key: 'home' }).lean()
  return shape(doc)
}

const saveHomeContent = async (
  data: Pick<IHomeContent, 'hero' | 'tiles' | 'trust'>,
  adminId: string,
) => {
  const doc = await HomeContent.findOneAndUpdate(
    { key: 'home' },
    { $set: { hero: data.hero, tiles: data.tiles, trust: data.trust, updatedBy: adminId } },
    { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true },
  ).lean()
  return shape(doc)
}

/** Back to the built-in hero, tiles and badges. */
const resetHomeContent = async () => {
  await HomeContent.deleteOne({ key: 'home' })
  return shape(null)
}

export const HomeContentServices = { getHomeContent, saveHomeContent, resetHomeContent }
