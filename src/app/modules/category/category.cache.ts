import { Category } from './category.model'

/**
 * Every product list and product page looked categories up in the database,
 * one more round trip each time. Categories are public, few and rarely change,
 * so keep them in memory for a minute. Any category write clears it, and a
 * category the cache does not know is still read from the database.
 */
const TTL_MS = 60_000
let cached: { at: number; list: Promise<any[]> } | null = null

export const getCachedCategories = (): Promise<any[]> => {
  if (!cached || Date.now() - cached.at > TTL_MS) {
    const list = Category.find({})
      .select('name image icon theme parent type')
      .lean()
      .exec()
      .then(rows => rows as any[])
    cached = { at: Date.now(), list }
    // A failed read must not stay cached.
    list.catch(() => {
      if (cached?.list === list) cached = null
    })
  }
  return cached.list
}

export const clearCategoryCache = () => {
  cached = null
}
