import crypto from 'crypto'
import { StatusCodes } from 'http-status-codes'
import { Types } from 'mongoose'
import ApiError from '../../../errors/ApiError'
import { io } from '../../../server'
import { initializeOrderShipping } from '../../../helpers/shippingHelper'
import {
  NotificationChannel,
  NotificationPriority,
  NotificationType,
} from '../notification/notification.interface'
import { NotificationServices } from '../notification/notification.service'
import { hasDeliveryAddress, savedDeliveryAddress } from '../order/orderAddress'
import { Order } from '../order/order.model'
import { Product } from '../product/product.model'
import { User } from '../user/user.model'
import { AuctionItem, LiveStream } from './auction.model'
import { IStreamGiveaway, StreamGiveaway } from './streamGiveaway.model'

export const GIVEAWAY_MIN_SECONDS = 15
export const GIVEAWAY_MAX_SECONDS = 600
export const GIVEAWAY_DEFAULT_SECONDS = 120

/** A draw that has not finished after this long was cut short by a restart. */
const STUCK_DRAW_MS = 60_000

const roomOf = (streamId: unknown) => `stream:${String(streamId)}`

const assertId = (id: string, what: string) => {
  if (!Types.ObjectId.isValid(id)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, `Invalid ${what}`)
  }
}

/** What the apps need to draw the giveaway card. */
const toView = (g: IStreamGiveaway, entered = false) => ({
  giveawayId: String(g._id),
  streamId: String(g.streamId),
  productId: String(g.productId),
  title: g.title,
  image: g.image || '',
  status: g.status,
  durationSeconds: g.durationSeconds,
  endsAt: g.endsAt,
  entries: g.entryCount || 0,
  entered,
  serverNow: new Date(),
})

// ── Holding the prize ───────────────────────────────────────────────────────

/** Takes one unit out of stock so it cannot be sold while people are joining. */
const reservePrize = async (productId: string, sellerId: string) => {
  const own = { _id: productId, sellerId, status: 'active' }
  const fromMany = await Product.findOneAndUpdate(
    { ...own, stock: { $gt: 1 } },
    { $inc: { stock: -1 } },
    { new: true },
  )
  if (fromMany) return fromMany
  return Product.findOneAndUpdate(
    { ...own, $or: [{ stock: 1 }, { stock: null }] },
    { $set: { stock: 0, status: 'pending' } },
    { new: true },
  )
}

const releasePrize = (productId: unknown) =>
  Product.updateOne({ _id: productId }, { $inc: { stock: 1 }, $set: { status: 'active' } })

// ── Giving the prize to the winner ──────────────────────────────────────────

/**
 * Makes the winner's $0 order and tells the winner. The caller has already
 * taken the item out of stock.
 */
export const awardGiveawayPrize = async (args: {
  streamId: Types.ObjectId | string
  sellerId: Types.ObjectId | string
  product: any
  winner: any
  title: string
}) => {
  const { streamId, sellerId, product, winner, title } = args
  // The winner's saved address, or "N/A" fields they fill in from the order
  // page; no label can be bought for an address that is not real.
  const shippingAddress = savedDeliveryAddress(winner)
  const needsAddress = !hasDeliveryAddress(shippingAddress)
  const payload: any = {
    buyerId: winner._id,
    sellerId,
    productId: product._id,
    streamId,
    isGiveaway: true,
    purchaseType: 'auction_win',
    paymentStatus: 'paid',
    deliveryStatus: 'pending',
    shippingAddress,
    amountDetails: {
      itemSubtotal: 0,
      shipping: 0,
      taxes: 0,
      processingFee: 0,
      charityContribution: 0,
      totalPaid: 0,
    },
  }
  await initializeOrderShipping(payload, product)
  const [order] = await Order.create([payload])
  const orderId = String((order as any)._id)
  const winnerId = String(winner._id)

  NotificationServices.createNotification({
    userId: winnerId,
    title: 'You won a giveaway',
    content: needsAddress
      ? `You won "${title}". Add your delivery address so the seller can ship it.`
      : `You won "${title}". It ships to your saved address.`,
    type: NotificationType.ORDER_UPDATE,
    channel: NotificationChannel.PUSH,
    priority: NotificationPriority.HIGH,
    metadata: { orderId, streamId: String(streamId), needsAddress: String(needsAddress) },
    actionUrl: `/orders/${orderId}`,
    actionText: needsAddress ? 'Add address' : 'View order',
  }).catch(err => console.error('Failed to notify giveaway winner:', err))

  io?.to(winnerId).emit('giveaway-won', {
    streamId: String(streamId),
    prizeName: title,
    orderId,
    needsAddress,
  })
  return order
}

// ── The clock ───────────────────────────────────────────────────────────────

const drawTimers = new Map<string, NodeJS.Timeout>()

/** Draws when the time is up. The sweeper is the backstop after a restart. */
const scheduleDraw = (giveawayId: string, endsAt: Date) => {
  const existing = drawTimers.get(giveawayId)
  if (existing) clearTimeout(existing)
  const timer = setTimeout(() => {
    drawTimers.delete(giveawayId)
    drawGiveaway(giveawayId).catch(err =>
      console.error(`[Giveaway] Draw failed for ${giveawayId}:`, err?.message),
    )
  }, Math.max(0, endsAt.getTime() - Date.now()) + 100)
  timer.unref?.()
  drawTimers.set(giveawayId, timer)
}

const clearDraw = (giveawayId: string) => {
  const timer = drawTimers.get(giveawayId)
  if (timer) clearTimeout(timer)
  drawTimers.delete(giveawayId)
}

// ── Host actions ────────────────────────────────────────────────────────────

const startGiveaway = async (
  streamId: string,
  sellerId: string,
  payload: { productId?: string; durationSeconds?: number },
) => {
  assertId(streamId, 'Stream ID')
  assertId(String(payload.productId || ''), 'Product ID')
  const productId = String(payload.productId)

  const stream = await LiveStream.findById(streamId).select('sellerId status')
  if (!stream) throw new ApiError(StatusCodes.NOT_FOUND, 'Live stream session not found')
  if (String(stream.sellerId) !== sellerId) {
    throw new ApiError(StatusCodes.FORBIDDEN, 'Only the host can run giveaways.')
  }
  if (stream.status !== 'live') {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Giveaways can only run during a live show.')
  }
  if (await StreamGiveaway.exists({ streamId, status: { $in: ['running', 'drawing'] } })) {
    throw new ApiError(StatusCodes.CONFLICT, 'A giveaway is already running in this show.')
  }
  if (await AuctionItem.exists({ productId, status: 'active' })) {
    throw new ApiError(StatusCodes.CONFLICT, 'This item is being auctioned right now.')
  }

  const asked = Math.round(Number(payload.durationSeconds))
  const durationSeconds = Number.isFinite(asked) && asked > 0
    ? Math.min(GIVEAWAY_MAX_SECONDS, Math.max(GIVEAWAY_MIN_SECONDS, asked))
    : GIVEAWAY_DEFAULT_SECONDS

  const product: any = await reservePrize(productId, sellerId)
  if (!product) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'This item is not yours or is no longer available.')
  }

  let giveaway: IStreamGiveaway
  try {
    giveaway = (await StreamGiveaway.create({
      streamId,
      sellerId,
      productId,
      title: product.title,
      image: product.images?.[0],
      durationSeconds,
      endsAt: new Date(Date.now() + durationSeconds * 1000),
    })) as unknown as IStreamGiveaway
  } catch (err: any) {
    await releasePrize(productId)
    if (err?.code === 11000) {
      throw new ApiError(StatusCodes.CONFLICT, 'A giveaway is already running in this show.')
    }
    throw err
  }

  scheduleDraw(String(giveaway._id), giveaway.endsAt)
  const view = toView(giveaway)
  io?.to(roomOf(streamId)).emit('giveaway-started', view)
  return view
}

const findOwn = async (streamId: string, giveawayId: string, sellerId: string) => {
  assertId(streamId, 'Stream ID')
  assertId(giveawayId, 'Giveaway ID')
  const giveaway = await StreamGiveaway.findOne({ _id: giveawayId, streamId })
  if (!giveaway) throw new ApiError(StatusCodes.NOT_FOUND, 'Giveaway not found.')
  if (String(giveaway.sellerId) !== sellerId) {
    throw new ApiError(StatusCodes.FORBIDDEN, 'Only the host can do that.')
  }
  return giveaway
}

/** The host draws now instead of waiting for the clock. */
const drawNow = async (streamId: string, giveawayId: string, sellerId: string) => {
  const giveaway = await findOwn(streamId, giveawayId, sellerId)
  if (giveaway.status !== 'running') {
    throw new ApiError(StatusCodes.CONFLICT, 'This giveaway has already ended.')
  }
  if (!giveaway.entryCount) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Nobody has joined yet.')
  }
  const result = await drawGiveaway(giveawayId, { force: true })
  if (!result) throw new ApiError(StatusCodes.CONFLICT, 'This giveaway has already ended.')
  return result
}

const cancelGiveaway = async (streamId: string, giveawayId: string, sellerId: string) => {
  await findOwn(streamId, giveawayId, sellerId)
  const cancelled = await StreamGiveaway.findOneAndUpdate(
    { _id: giveawayId, status: 'running' },
    { $set: { status: 'cancelled' } },
    { new: true },
  )
  if (!cancelled) throw new ApiError(StatusCodes.CONFLICT, 'This giveaway has already ended.')
  clearDraw(giveawayId)
  await releasePrize(cancelled.productId)
  const view = toView(cancelled as unknown as IStreamGiveaway)
  io?.to(roomOf(streamId)).emit('giveaway-ended', { ...view, reason: 'cancelled' })
  return view
}

// ── Viewer actions ──────────────────────────────────────────────────────────

const joinGiveaway = async (streamId: string, giveawayId: string, userId: string) => {
  assertId(streamId, 'Stream ID')
  assertId(giveawayId, 'Giveaway ID')
  const current = await StreamGiveaway.findOne({ _id: giveawayId, streamId }).select('sellerId')
  if (!current) throw new ApiError(StatusCodes.NOT_FOUND, 'Giveaway not found.')
  if (String(current.sellerId) === userId) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'You cannot join your own giveaway.')
  }
  const blocked = await User.exists({
    $or: [
      { _id: current.sellerId, blockedUsers: userId },
      { _id: userId, blockedUsers: current.sellerId },
    ],
  })
  if (blocked) throw new ApiError(StatusCodes.FORBIDDEN, 'You cannot join this giveaway.')

  // One entry per person: a second tap matches nothing and changes nothing.
  const joined = await StreamGiveaway.findOneAndUpdate(
    {
      _id: giveawayId,
      status: 'running',
      endsAt: { $gt: new Date() },
      entrants: { $ne: userId },
    },
    { $addToSet: { entrants: userId }, $inc: { entryCount: 1 } },
    { new: true },
  )
  if (joined) {
    const view = toView(joined as unknown as IStreamGiveaway, true)
    io?.to(roomOf(streamId)).emit('giveaway-entries', {
      giveawayId,
      streamId,
      entries: view.entries,
    })
    return view
  }

  const existing = await StreamGiveaway.findOne({ _id: giveawayId, entrants: userId })
  if (!existing || existing.status !== 'running') {
    throw new ApiError(StatusCodes.CONFLICT, 'This giveaway has ended.')
  }
  return toView(existing as unknown as IStreamGiveaway, true)
}

/** The open giveaway in a show, for someone who has just come in. */
const getCurrentGiveaway = async (streamId: string, userId?: string) => {
  assertId(streamId, 'Stream ID')
  const giveaway = await StreamGiveaway.findOne({ streamId, status: 'running' }).lean()
  if (!giveaway) return null
  const entered = userId
    ? Boolean(await StreamGiveaway.exists({ _id: giveaway._id, entrants: userId }))
    : false
  return toView(giveaway as unknown as IStreamGiveaway, entered)
}

// ── The draw ────────────────────────────────────────────────────────────────

/**
 * Closes the giveaway and picks one entrant at random. Claiming it is atomic,
 * so the timer, the sweeper and the host's "Draw now" cannot draw twice.
 * Returns null when somebody else already closed it.
 */
async function drawGiveaway(giveawayId: string, opts: { force?: boolean } = {}) {
  const claimed: any = await StreamGiveaway.findOneAndUpdate(
    {
      _id: giveawayId,
      status: 'running',
      ...(opts.force ? {} : { endsAt: { $lte: new Date() } }),
    },
    { $set: { status: 'drawing' } },
    { new: true },
  ).select('+entrants')
  if (!claimed) return null
  clearDraw(giveawayId)
  return finishDraw(claimed)
}

const finishDraw = async (giveaway: any) => {
  const room = roomOf(giveaway.streamId)

  // Keep the first pick if an earlier attempt was cut short.
  let winner: any = giveaway.winnerId ? await User.findById(giveaway.winnerId) : null
  const pool: string[] = (giveaway.entrants || []).map(String)
  while (!winner && pool.length) {
    const [pick] = pool.splice(crypto.randomInt(pool.length), 1)
    winner = await User.findById(pick) // skips accounts deleted since joining
  }

  if (!winner) {
    await StreamGiveaway.updateOne({ _id: giveaway._id }, { $set: { status: 'no_entries' } })
    await releasePrize(giveaway.productId)
    const view = { ...toView(giveaway), status: 'no_entries' as const }
    io?.to(room).emit('giveaway-ended', { ...view, reason: 'no_entries' })
    return { ...view, winner: null }
  }

  await StreamGiveaway.updateOne({ _id: giveaway._id }, { $set: { winnerId: winner._id } })

  const product: any = await Product.findById(giveaway.productId)
  let order: any = await Order.findOne({
    streamId: giveaway.streamId,
    productId: giveaway.productId,
    buyerId: winner._id,
    isGiveaway: true,
    createdAt: { $gte: giveaway.createdAt },
  })
  if (!order && product) {
    order = await awardGiveawayPrize({
      streamId: giveaway.streamId,
      sellerId: giveaway.sellerId,
      product,
      winner,
      title: giveaway.title,
    })
  }
  // The unit was taken at the start; the last one is now really gone.
  await Product.updateOne(
    { _id: giveaway.productId, status: 'pending', stock: { $lte: 0 } },
    { $set: { status: 'sold' } },
  )
  await StreamGiveaway.updateOne(
    { _id: giveaway._id },
    { $set: { status: 'completed', orderId: order?._id } },
  )

  const winnerData = {
    id: String(winner._id),
    name: winner.fullName || winner.name || 'Lucky Viewer',
  }
  const view = { ...toView(giveaway), status: 'completed' as const }
  // Same event and fields the apps already listen for.
  io?.to(room).emit('giveaway-winner', {
    ...view,
    prizeName: giveaway.title,
    itemImage: giveaway.image,
    winner: winnerData,
    winnerName: winnerData.name,
    buyerId: winnerData.id,
    timestamp: new Date(),
  })
  return { ...view, winner: winnerData, orderId: order ? String(order._id) : null }
}

/** Draws anything overdue, and finishes draws a restart cut short. */
const sweepGiveaways = async () => {
  const due = await StreamGiveaway.find({
    status: 'running',
    endsAt: { $lte: new Date(Date.now() - 3000) },
  }).select('_id').lean()
  for (const g of due) {
    await drawGiveaway(String(g._id)).catch(err =>
      console.error(`[Giveaway] Sweep failed for ${g._id}:`, err?.message),
    )
  }

  const stuckBefore = new Date(Date.now() - STUCK_DRAW_MS)
  const stuck = await StreamGiveaway.find({ status: 'drawing', updatedAt: { $lte: stuckBefore } })
    .select('_id')
    .lean()
  for (const g of stuck) {
    // Touching updatedAt claims it, so two servers do not both finish it.
    const mine = await StreamGiveaway.findOneAndUpdate(
      { _id: g._id, status: 'drawing', updatedAt: { $lte: stuckBefore } },
      { $set: { updatedAt: new Date() } },
      { new: true },
    ).select('+entrants')
    if (mine) {
      await finishDraw(mine).catch(err =>
        console.error(`[Giveaway] Could not finish ${g._id}:`, err?.message),
      )
    }
  }
}

export const StreamGiveawayServices = {
  startGiveaway,
  drawNow,
  cancelGiveaway,
  joinGiveaway,
  getCurrentGiveaway,
  drawGiveaway,
  sweepGiveaways,
}
