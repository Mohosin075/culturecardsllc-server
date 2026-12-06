import { PipelineStage, Types } from 'mongoose'
import { Product } from '../product/product.model'
import { LiveStream } from '../auction/auction.model'
import { User } from '../user/user.model'
import { Category } from '../category/category.model'
import { SearchLog } from './search.model'
import { escapeRegex } from '../../../helpers/escapeRegex'

/**
 * One search across products, live shows, sellers and categories.
 *
 * Matching is case-insensitive "contains" on the fields people type
 * (escaped regex, so any text is safe). At AREIS's size this is fast on
 * MongoDB alone; a hosted search service is not needed yet.
 *
 * Ranking (relevance): exact title > title starts with > title contains >
 * seller / category / item match > description. Live shows always come
 * before upcoming ones. Ties go to newer listings or bigger audiences.
 */

export type SearchType = 'top' | 'products' | 'shows' | 'sellers' | 'categories'

export interface SearchParams {
  q: string
  type: SearchType
  page: number
  limit: number
  category?: string
  minPrice?: number
  maxPrice?: number
  sellerId?: string
  sort?: string
  showStatus?: 'live' | 'upcoming' | 'all'
  log?: boolean
  userId?: string
}

const SELLER_FIELDS = {
  _id: 1,
  name: 1,
  fullName: 1,
  username: 1,
  profile: 1,
  sellerVerified: 1,
  isCelebrity: 1,
}

/** Upcoming shows whose start time passed more than this long ago are stale. */
const STALE_SCHEDULED_MS = 6 * 60 * 60 * 1000

const normalizeTerm = (q: string) =>
  q.trim().replace(/\s+/g, ' ').toLowerCase().slice(0, 60)

const oid = (id: string) => new Types.ObjectId(id)

/** Users the viewer blocked or who blocked the viewer: hidden everywhere. */
const blockedIds = async (userId?: string): Promise<Types.ObjectId[]> => {
  if (!userId || !Types.ObjectId.isValid(userId)) return []
  const [me, blockers] = await Promise.all([
    User.findById(userId).select('blockedUsers').lean(),
    User.find({ blockedUsers: oid(userId) }).select('_id').lean(),
  ])
  const ids = [
    ...(((me as { blockedUsers?: Types.ObjectId[] } | null)?.blockedUsers) ?? []),
    ...blockers.map(b => b._id as Types.ObjectId),
  ]
  return ids.map(i => new Types.ObjectId(String(i)))
}

/** A category and its subcategories, so "Sports Cards" also finds "Basketball". */
const categoryWithChildren = async (category?: string) => {
  if (!category || !Types.ObjectId.isValid(category)) return null
  const children = await Category.find({ parent: oid(category) }).select('_id').lean()
  return [oid(category), ...children.map(c => c._id as Types.ObjectId)]
}

interface Context {
  rx: RegExp | null
  exact: RegExp | null
  starts: RegExp | null
  blocked: Types.ObjectId[]
  sellerIds: Types.ObjectId[]
  categoryIds: Types.ObjectId[]
}

const buildContext = async (q: string, userId?: string): Promise<Context> => {
  const text = q.trim()
  const blocked = await blockedIds(userId)
  if (!text) {
    return { rx: null, exact: null, starts: null, blocked, sellerIds: [], categoryIds: [] }
  }
  const safe = escapeRegex(text)
  const handle = escapeRegex(text.replace(/^@/, ''))
  const rx = new RegExp(safe, 'i')
  const [sellers, categories] = await Promise.all([
    handle.length >= 2
      ? User.find({
          status: { $ne: 'deleted' },
          $or: [
            { name: new RegExp(handle, 'i') },
            { fullName: new RegExp(handle, 'i') },
            { username: new RegExp(handle, 'i') },
          ],
        })
          .select('_id')
          .limit(100)
          .lean()
      : Promise.resolve([]),
    Category.find({ name: rx, isActive: { $ne: false } }).select('_id').limit(50).lean(),
  ])
  const categoryIds = categories.map(c => c._id as Types.ObjectId)
  if (categoryIds.length) {
    const subs = await Category.find({ parent: { $in: categoryIds } }).select('_id').lean()
    categoryIds.push(...subs.map(c => c._id as Types.ObjectId))
  }
  return {
    rx,
    exact: new RegExp(`^${safe}$`, 'i'),
    starts: new RegExp(`^${safe}`, 'i'),
    blocked,
    sellerIds: sellers.map(s => s._id as Types.ObjectId),
    categoryIds,
  }
}

const paginate = (page: number, limit: number): PipelineStage[] => [
  {
    $facet: {
      items: [{ $skip: (page - 1) * limit }, { $limit: limit }],
      total: [{ $count: 'n' }],
    },
  },
]

const unpack = (res: Array<{ items: unknown[]; total: Array<{ n: number }> }>, page: number, limit: number) => {
  const total = res[0]?.total[0]?.n ?? 0
  return {
    items: res[0]?.items ?? [],
    meta: { page, limit, total, totalPage: Math.ceil(total / limit) },
  }
}

// ---------------------------------------------------------------- products

const searchProducts = async (p: SearchParams, ctx: Context) => {
  const match: Record<string, unknown> = {
    status: 'active',
    allowTrade: { $ne: false }, // private inventory is never public
    isTradeOnly: { $ne: true },
  }
  if (ctx.blocked.length) match.sellerId = { $nin: ctx.blocked }
  if (p.sellerId && Types.ObjectId.isValid(p.sellerId)) {
    match.sellerId = ctx.blocked.some(b => String(b) === p.sellerId)
      ? { $in: [] }
      : oid(p.sellerId)
  }
  const cats = await categoryWithChildren(p.category)
  if (cats) match.category = { $in: cats }
  if (ctx.rx) {
    match.$or = [
      { title: ctx.rx },
      { description: ctx.rx },
      ...(ctx.sellerIds.length ? [{ sellerId: { $in: ctx.sellerIds } }] : []),
      ...(ctx.categoryIds.length ? [{ category: { $in: ctx.categoryIds } }] : []),
    ]
  }

  const price = {
    $cond: [{ $gt: [{ $ifNull: ['$buyNowPrice', 0] }, 0] }, '$buyNowPrice', { $ifNull: ['$estValue', 0] }],
  }
  const pipeline: PipelineStage[] = [{ $match: match }, { $addFields: { price } }]
  const priceMatch: Record<string, number> = {}
  if (p.minPrice !== undefined) priceMatch.$gte = p.minPrice
  if (p.maxPrice !== undefined) priceMatch.$lte = p.maxPrice
  if (Object.keys(priceMatch).length) pipeline.push({ $match: { price: priceMatch } })

  if (ctx.rx) {
    pipeline.push({
      $addFields: {
        score: {
          $add: [
            { $cond: [{ $regexMatch: { input: '$title', regex: ctx.exact! } }, 100, 0] },
            { $cond: [{ $regexMatch: { input: '$title', regex: ctx.starts! } }, 50, 0] },
            { $cond: [{ $regexMatch: { input: '$title', regex: ctx.rx } }, 40, 0] },
            { $cond: [{ $in: ['$sellerId', ctx.sellerIds] }, 25, 0] },
            { $cond: [{ $in: ['$category', ctx.categoryIds] }, 20, 0] },
            { $cond: [{ $regexMatch: { input: { $ifNull: ['$description', ''] }, regex: ctx.rx } }, 5, 0] },
            { $cond: [{ $gt: ['$boostedUntil', new Date()] }, 5, 0] },
          ],
        },
      },
    })
  }

  const sort: Record<string, 1 | -1> =
    p.sort === 'price_asc'
      ? { price: 1, createdAt: -1 }
      : p.sort === 'price_desc'
        ? { price: -1, createdAt: -1 }
        : p.sort === 'newest' || !ctx.rx
          ? { createdAt: -1 }
          : { score: -1, createdAt: -1 }
  pipeline.push({ $sort: { ...sort, _id: -1 } }, ...paginate(p.page, p.limit))

  const res = await Product.aggregate(pipeline)
  const out = unpack(res, p.page, p.limit)
  await Product.populate(out.items, [
    { path: 'sellerId', select: SELLER_FIELDS },
    { path: 'category', select: { name: 1 } },
  ])
  out.items = (out.items as Array<Record<string, unknown>>).map(i => ({
    _id: i._id,
    title: i.title,
    images: ((i.images as string[] | undefined) ?? []).slice(0, 1),
    price: i.price,
    buyNowPrice: i.buyNowPrice,
    estValue: i.estValue,
    condition: i.condition,
    allowTrade: i.allowTrade,
    allowOffers: i.allowOffers,
    status: i.status,
    category: i.category,
    sellerId: i.sellerId,
    createdAt: i.createdAt,
  }))
  return out
}

// ------------------------------------------------------------------- shows

const searchShows = async (p: SearchParams, ctx: Context) => {
  const now = Date.now()
  const upcoming = {
    status: 'scheduled',
    $or: [
      { scheduledStartTime: { $gte: new Date(now - STALE_SCHEDULED_MS) } },
      { scheduledAt: { $gte: new Date(now - STALE_SCHEDULED_MS) } },
    ],
  }
  const statusMatch =
    p.showStatus === 'live'
      ? { status: 'live' }
      : p.showStatus === 'upcoming'
        ? upcoming
        : { $or: [{ status: 'live' }, upcoming] }

  const and: Record<string, unknown>[] = [statusMatch]
  if (ctx.blocked.length) and.push({ sellerId: { $nin: ctx.blocked } })

  // Shows have no category of their own; they belong to the categories of
  // the items they sell.
  const cats = await categoryWithChildren(p.category)
  if (cats) {
    const items = await Product.find({ category: { $in: cats } }).select('_id').limit(2000).lean()
    const ids = items.map(i => i._id)
    and.push({ $or: [{ inventoryIds: { $in: ids } }, { pinnedProductId: { $in: ids } }] })
  }

  let itemIds: Types.ObjectId[] = []
  if (ctx.rx) {
    const itemFilter: Record<string, unknown>[] = [{ title: ctx.rx }]
    if (ctx.categoryIds.length) itemFilter.push({ category: { $in: ctx.categoryIds } })
    const items = await Product.find({ $or: itemFilter }).select('_id').limit(2000).lean()
    itemIds = items.map(i => i._id as Types.ObjectId)
    and.push({
      $or: [
        { title: ctx.rx },
        { description: ctx.rx },
        ...(ctx.sellerIds.length ? [{ sellerId: { $in: ctx.sellerIds } }] : []),
        ...(itemIds.length
          ? [{ inventoryIds: { $in: itemIds } }, { pinnedProductId: { $in: itemIds } }]
          : []),
      ],
    })
  }

  const pipeline: PipelineStage[] = [
    { $match: { $and: and } },
    {
      $addFields: {
        isLive: { $eq: ['$status', 'live'] },
        startsAt: { $ifNull: ['$scheduledStartTime', '$scheduledAt'] },
        score: ctx.rx
          ? {
              $add: [
                { $cond: [{ $regexMatch: { input: '$title', regex: ctx.exact! } }, 100, 0] },
                { $cond: [{ $regexMatch: { input: '$title', regex: ctx.starts! } }, 50, 0] },
                { $cond: [{ $regexMatch: { input: '$title', regex: ctx.rx } }, 40, 0] },
                { $cond: [{ $in: ['$sellerId', ctx.sellerIds] }, 25, 0] },
                {
                  $cond: [
                    { $gt: [{ $size: { $setIntersection: [{ $ifNull: ['$inventoryIds', []] }, itemIds] } }, 0] },
                    20,
                    0,
                  ],
                },
              ],
            }
          : 0,
      },
    },
  ]
  const sort: Record<string, 1 | -1> =
    p.sort === 'viewers'
      ? { isLive: -1, viewersCount: -1, startsAt: 1 }
      : p.sort === 'soonest'
        ? { isLive: -1, startsAt: 1 }
        : { isLive: -1, isCelebrity: -1, score: -1, viewersCount: -1, startsAt: 1 }
  pipeline.push({ $sort: { ...sort, _id: -1 } }, ...paginate(p.page, p.limit))

  const res = await LiveStream.aggregate(pipeline)
  const out = unpack(res, p.page, p.limit)
  await LiveStream.populate(out.items, [
    { path: 'sellerId', select: SELLER_FIELDS },
    { path: 'pinnedProductId', select: { title: 1, images: 1, category: 1 } },
  ])

  // The category of the first item, as a label on the card.
  const firstItems = (out.items as Array<Record<string, unknown>>)
    .map(s => ((s.inventoryIds as Types.ObjectId[] | undefined) ?? [])[0])
    .filter(Boolean)
  const itemDocs = firstItems.length
    ? await Product.find({ _id: { $in: firstItems } })
        .select('category images')
        .populate('category', 'name')
        .lean()
    : []
  const byId = new Map(itemDocs.map(d => [String(d._id), d]))

  out.items = (out.items as Array<Record<string, unknown>>).map(s => {
    const first = byId.get(String(((s.inventoryIds as Types.ObjectId[] | undefined) ?? [])[0]))
    const pinned = s.pinnedProductId as { images?: string[] } | null
    const cat = (first as { category?: { name?: string } } | undefined)?.category
    return {
      _id: s._id,
      title: s.title,
      description: s.description,
      coverImage:
        (s.coverImage as string) ||
        pinned?.images?.[0] ||
        (first as { images?: string[] } | undefined)?.images?.[0] ||
        '',
      status: s.status,
      isLive: s.isLive,
      isCelebrity: s.isCelebrity,
      viewersCount: s.viewersCount ?? 0,
      scheduledStartTime: s.startsAt ?? null,
      startedAt: s.startedAt ?? null,
      agoraChannelName: s.agoraChannelName,
      sellerId: s.sellerId,
      itemCount: ((s.inventoryIds as unknown[] | undefined) ?? []).length,
      categoryName: cat?.name ?? null,
    }
  })
  return out
}

// ----------------------------------------------------------------- sellers

const searchSellers = async (p: SearchParams, ctx: Context) => {
  const match: Record<string, unknown> = {
    status: 'active',
    roles: 'seller',
  }
  if (ctx.blocked.length) match._id = { $nin: ctx.blocked }
  if (ctx.rx) {
    const handle = new RegExp(escapeRegex(p.q.trim().replace(/^@/, '')), 'i')
    match.$or = [{ name: handle }, { fullName: handle }, { username: handle }]
  }
  const cats = await categoryWithChildren(p.category)
  if (cats) {
    const sellers = await Product.distinct('sellerId', { category: { $in: cats }, status: 'active' })
    match._id = { ...(match._id as object | undefined), $in: sellers }
  }

  const exactHandle = ctx.rx ? new RegExp(`^@?${escapeRegex(p.q.trim().replace(/^@/, ''))}$`, 'i') : null
  const pipeline: PipelineStage[] = [
    { $match: match },
    {
      $lookup: {
        from: 'follows',
        localField: '_id',
        foreignField: 'followingId',
        as: 'f',
        pipeline: [{ $project: { _id: 1 } }],
      },
    },
    {
      $lookup: {
        from: 'livestreams',
        let: { uid: '$_id' },
        pipeline: [
          { $match: { $expr: { $and: [{ $eq: ['$sellerId', '$$uid'] }, { $eq: ['$status', 'live'] }] } } },
          { $project: { _id: 1, title: 1, viewersCount: 1 } },
          { $limit: 1 },
        ],
        as: 'live',
      },
    },
    {
      $addFields: {
        followersCount: { $size: '$f' },
        liveStream: { $arrayElemAt: ['$live', 0] },
        score: exactHandle
          ? {
              $add: [
                { $cond: [{ $regexMatch: { input: { $ifNull: ['$username', ''] }, regex: exactHandle } }, 100, 0] },
                { $cond: [{ $regexMatch: { input: { $ifNull: ['$fullName', ''] }, regex: ctx.exact! } }, 80, 0] },
                { $cond: [{ $regexMatch: { input: { $ifNull: ['$name', ''] }, regex: ctx.exact! } }, 80, 0] },
                { $cond: [{ $regexMatch: { input: { $ifNull: ['$fullName', ''] }, regex: ctx.starts! } }, 30, 0] },
                { $cond: [{ $regexMatch: { input: { $ifNull: ['$username', ''] }, regex: ctx.starts! } }, 30, 0] },
              ],
            }
          : 0,
      },
    },
    { $addFields: { isLive: { $gt: [{ $size: '$live' }, 0] } } },
    {
      $sort:
        p.sort === 'followers'
          ? { followersCount: -1, _id: -1 }
          : { score: -1, isLive: -1, sellerVerified: -1, followersCount: -1, _id: -1 },
    },
    ...paginate(p.page, p.limit),
  ]
  const res = await User.aggregate(pipeline)
  const out = unpack(res, p.page, p.limit)

  let following = new Set<string>()
  if (p.userId && Types.ObjectId.isValid(p.userId) && out.items.length) {
    const { Follow } = await import('../follow/follow.model')
    const rows = await Follow.find({
      followerId: oid(p.userId),
      followingId: { $in: (out.items as Array<{ _id: Types.ObjectId }>).map(u => u._id) },
    })
      .select('followingId')
      .lean()
    following = new Set(rows.map(r => String(r.followingId)))
  }

  out.items = (out.items as Array<Record<string, unknown>>).map(u => ({
    _id: u._id,
    name: u.name,
    fullName: u.fullName,
    username: u.username,
    profile: u.profile,
    description: u.description,
    sellerVerified: u.sellerVerified,
    isCelebrity: u.isCelebrity,
    followersCount: u.followersCount,
    isLive: u.isLive,
    liveStream: u.liveStream ?? null,
    isFollowing: following.has(String(u._id)),
    isMe: p.userId ? String(u._id) === p.userId : false,
  }))
  return out
}

// -------------------------------------------------------------- categories

const searchCategories = async (p: SearchParams, ctx: Context) => {
  const match: Record<string, unknown> = { isActive: { $ne: false } }
  if (ctx.rx) match.name = ctx.rx
  const pipeline: PipelineStage[] = [
    { $match: match },
    {
      $lookup: {
        from: 'categories',
        localField: 'parent',
        foreignField: '_id',
        as: 'parentDoc',
        pipeline: [{ $project: { name: 1 } }],
      },
    },
    {
      $lookup: {
        from: 'categories',
        localField: '_id',
        foreignField: 'parent',
        as: 'children',
        pipeline: [{ $project: { _id: 1 } }],
      },
    },
    {
      $lookup: {
        from: 'products',
        let: { ids: { $concatArrays: [['$_id'], '$children._id'] } },
        pipeline: [
          {
            $match: {
              status: 'active',
              allowTrade: { $ne: false },
              isTradeOnly: { $ne: true },
              $expr: { $in: ['$category', '$$ids'] },
            },
          },
          { $count: 'n' },
        ],
        as: 'pc',
      },
    },
    {
      $addFields: {
        productCount: { $ifNull: [{ $arrayElemAt: ['$pc.n', 0] }, 0] },
        parentName: { $arrayElemAt: ['$parentDoc.name', 0] },
        score: ctx.rx
          ? {
              $add: [
                { $cond: [{ $regexMatch: { input: '$name', regex: ctx.exact! } }, 100, 0] },
                { $cond: [{ $regexMatch: { input: '$name', regex: ctx.starts! } }, 50, 0] },
              ],
            }
          : 0,
      },
    },
    { $sort: { score: -1, productCount: -1, name: 1 } },
    ...paginate(p.page, p.limit),
  ]
  const res = await Category.aggregate(pipeline)
  const out = unpack(res, p.page, p.limit)
  out.items = (out.items as Array<Record<string, unknown>>).map(c => ({
    _id: c._id,
    name: c.name,
    image: c.image,
    icon: c.icon,
    type: c.type,
    parentName: c.parentName ?? null,
    productCount: c.productCount,
  }))
  return out
}

// ----------------------------------------------------------------- logging

const logSearch = async (q: string) => {
  const term = normalizeTerm(q)
  if (term.length < 2) return
  const day = new Date().toISOString().slice(0, 10)
  await SearchLog.updateOne({ term, day }, { $inc: { count: 1 } }, { upsert: true })
  trendingCache = null
}

// ------------------------------------------------------------------- entry

const search = async (p: SearchParams) => {
  const ctx = await buildContext(p.q, p.userId)

  if (p.type === 'top') {
    const small = { ...p, page: 1, limit: Math.min(p.limit, 8) }
    const [products, shows, sellers, categories] = await Promise.all([
      searchProducts(small, ctx),
      searchShows({ ...small, sort: undefined }, ctx),
      ctx.rx ? searchSellers({ ...small, limit: Math.min(p.limit, 5) }, ctx) : null,
      ctx.rx ? searchCategories({ ...small, limit: Math.min(p.limit, 6) }, ctx) : null,
    ])
    const found =
      products.meta.total + shows.meta.total + (sellers?.meta.total ?? 0) + (categories?.meta.total ?? 0)
    if (p.log && found > 0) await logSearch(p.q).catch(() => undefined)
    const pack = (r: { items: unknown[]; meta: { total: number } } | null) =>
      r ? { items: r.items, total: r.meta.total } : { items: [], total: 0 }
    return {
      data: {
        products: pack(products),
        shows: pack(shows),
        sellers: pack(sellers),
        categories: pack(categories),
      },
      meta: undefined,
    }
  }

  const fn =
    p.type === 'products'
      ? searchProducts
      : p.type === 'shows'
        ? searchShows
        : p.type === 'sellers'
          ? searchSellers
          : searchCategories
  const r = await fn(p, ctx)
  if (p.log && p.page === 1 && r.meta.total > 0) await logSearch(p.q).catch(() => undefined)
  return { data: r.items, meta: r.meta }
}

// ---------------------------------------------------------------- trending

let trendingCache: { at: number; value: unknown } | null = null

/**
 * What people searched most in the last 7 days (at least twice), plus the
 * categories the team marked trending in the dashboard. Cached 5 minutes.
 */
const trending = async () => {
  if (trendingCache && Date.now() - trendingCache.at < 5 * 60 * 1000) return trendingCache.value
  const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
  const [searches, categories] = await Promise.all([
    SearchLog.aggregate([
      { $match: { day: { $gte: since } } },
      { $group: { _id: '$term', count: { $sum: '$count' } } },
      { $match: { count: { $gte: 2 } } },
      { $sort: { count: -1, _id: 1 } },
      { $limit: 10 },
      { $project: { _id: 0, term: '$_id', count: 1 } },
    ]),
    Category.find({ isActive: { $ne: false }, $or: [{ isTrending: true }, { isPopular: true }] })
      .select('name image icon isTrending trendingBadge')
      .sort({ isTrending: -1, name: 1 })
      .limit(12)
      .lean(),
  ])
  const value = { searches, categories }
  trendingCache = { at: Date.now(), value }
  return value
}

export const SearchService = { search, trending }
