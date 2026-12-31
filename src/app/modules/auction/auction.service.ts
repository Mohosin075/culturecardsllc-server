import crypto from 'crypto'
import { hasDeliveryAddress, savedDeliveryAddress } from '../order/orderAddress'
import { awardGiveawayPrize } from './streamGiveaway.service'
import { ShippingServices } from '../shipping/shipping.service'
import { PACKAGE_TYPES } from '../shipping/shipping.constants'
import { StatusCodes } from 'http-status-codes'
import ApiError from '../../../errors/ApiError'
import { LiveStream, AuctionItem } from './auction.model'
import { SavedShow } from './savedShow.model'
import { ILiveStream, IAuctionItem } from './auction.interface'
import { RtcTokenBuilder, RtcRole } from 'agora-access-token'
import config from '../../../config'
import { Types } from 'mongoose'
import stripe from '../../../config/stripe'
import { Product } from '../product/product.model'
import { User } from '../user/user.model'
import { io } from '../../../server'
import { Order } from '../order/order.model'
import { notifySellerOfNewOrder } from '../order/order.service'
import { initializeOrderShipping } from '../../../helpers/shippingHelper'
import { SellerServices } from '../seller/seller.service'
import { MarketplaceCharge } from '../payment/marketplaceCharge'
import {
  chargeSavedCard,
  orderMoneyFromIntent,
  platformSaleData,
  usesPlatformCharge,
} from '../payment/platformCharge'
import { SellerPayoutServices } from '../payment/sellerPayout.service'
import { Chat } from '../chat/chat.model'
import { Message } from '../message/message.model'
import { NotificationIntegration } from '../notification/notification.integration'
import { NotificationServices } from '../notification/notification.service'
import { notifyUser } from '../notification/notify'
import { NotificationType, NotificationChannel, NotificationPriority } from '../notification/notification.interface'
import { Payment } from '../payment/payment.model'
import { PartnerService } from '../partner/partner.service'
import { GiveawayService } from '../giveaway/giveaway.service'
import { Category } from '../category/category.model'
import { Tip } from '../tip/tip.model'

const generateAgoraToken = async (
  channelName: string,
  uid: number = 0,
  role: 'publisher' | 'subscriber' = 'subscriber',
  requestingUserId?: string,
): Promise<{
  token: string
  appId: string
  channelName: string
  uid: number
}> => {
  const appId = config.agora.app_id
  const appCertificate = config.agora.app_certificate

  if (!appId || !appCertificate) {
    throw new ApiError(
      StatusCodes.INTERNAL_SERVER_ERROR,
      'Agora configuration (App ID or App Certificate) is missing from system configuration.',
    )
  }

  // Security: only the stream's host may get a publisher (broadcast) token
  if (role === 'publisher') {
    const hostStream = await LiveStream.findOne({ agoraChannelName: channelName }).select('sellerId status')
    if (!hostStream || !requestingUserId || hostStream.sellerId.toString() !== requestingUserId) {
      throw new ApiError(
        StatusCodes.FORBIDDEN,
        'Only the host of this live show can broadcast on it.',
      )
    }
    if (hostStream.status === 'ended') {
      throw new ApiError(StatusCodes.FORBIDDEN, 'This live show has ended.')
    }
    await SellerServices.assertSellerCanSell(requestingUserId)
  }

  if (requestingUserId) {
    const liveStream = await LiveStream.findOne({ agoraChannelName: channelName })
    if (liveStream) {
      const isBlocked = await User.findOne({
        _id: { $in: [requestingUserId, liveStream.sellerId.toString()] },
        blockedUsers: { $in: [requestingUserId, liveStream.sellerId.toString()] },
      })
      if (isBlocked) {
        throw new ApiError(
          StatusCodes.FORBIDDEN,
          'Cannot access this stream due to block restrictions.',
        )
      }
    }
  }

  const agoraRole =
    role === 'publisher' ? RtcRole.PUBLISHER : RtcRole.SUBSCRIBER
  const expirationTimeInSeconds = 3600 * 2 // 2 hours
  const currentTimestamp = Math.floor(Date.now() / 1000)
  const privilegeExpiredTs = currentTimestamp + expirationTimeInSeconds

  const token = RtcTokenBuilder.buildTokenWithUid(
    appId,
    appCertificate,
    channelName,
    uid,
    agoraRole,
    privilegeExpiredTs,
  )

  return {
    token,
    appId,
    channelName,
    uid,
  }
}

const createLiveStream = async (
  payload: Partial<ILiveStream>,
): Promise<ILiveStream> => {
  const seller = await User.findById(payload.sellerId)
  if (!seller) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Seller not found')
  }

  // Seller activation (client spec, section 5): a seller cannot livestream
  // until AREIS approved them and Stripe cleared them for payouts.
  await SellerServices.assertSellerCanSell(seller._id)

  if (!payload.agoraChannelName) {
    payload.agoraChannelName = `channel_${Date.now()}_${Math.floor(Math.random() * 1000)}`
  }

  // Determine status & timestamps
  if (!payload.status) {
    payload.status = payload.scheduledStartTime ? 'scheduled' : 'live'
  }

  // Auto-inherit isCelebrity from seller if not explicitly provided
  if (payload.isCelebrity === undefined) {
    payload.isCelebrity = Boolean(seller.isCelebrity)
  }

  if (payload.status === 'live') {
    payload.startedAt = new Date()
  }

  const stream = await LiveStream.create(payload)

  // Send go live notification if immediate live
  if (stream.status === 'live') {
    NotificationIntegration.onLiveStreamGoLive(
      stream.sellerId.toString(),
      (stream as any)._id.toString(),
      stream.title,
    ).catch(err => console.error('Failed to send go-live notification:', err))
  }

  return stream
}

const startScheduledStream = async (
  streamId: string,
  sellerId: string,
): Promise<ILiveStream> => {
  if (!Types.ObjectId.isValid(streamId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Invalid Stream ID')
  }

  const stream = await LiveStream.findById(streamId)
  if (!stream) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Live stream session not found')
  }

  if (stream.sellerId.toString() !== sellerId) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      'Unauthorized: Only the stream host can start this scheduled show.',
    )
  }

  await SellerServices.assertSellerCanSell(sellerId)

  stream.status = 'live'
  stream.startedAt = new Date()
  await stream.save()

  // Trigger push notification to seller's followers
  NotificationIntegration.onLiveStreamGoLive(
    stream.sellerId.toString(),
    (stream as any)._id.toString(),
    stream.title,
  ).catch(err => console.error('Failed to send go-live notification for scheduled stream:', err))

  return stream
}

const toggleBookmarkShow = async (
  userId: string,
  streamId: string,
): Promise<{ isBookmarked: boolean }> => {
  if (!Types.ObjectId.isValid(streamId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Invalid Stream ID')
  }

  const stream = await LiveStream.findById(streamId)
  if (!stream) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Live stream session not found')
  }

  const existing = await SavedShow.findOne({ userId, streamId })
  if (existing) {
    await SavedShow.findByIdAndDelete(existing._id)
    return { isBookmarked: false }
  } else {
    await SavedShow.create({ userId, streamId })
    return { isBookmarked: true }
  }
}

const getSavedShows = async (userId: string) => {
  const savedDocs = await SavedShow.find({ userId })
    .populate({
      path: 'streamId',
      populate: [
        { path: 'sellerId', select: 'name fullName email image photo profile isCelebrity' },
        { path: 'inventoryIds' },
      ],
    })
    .sort({ createdAt: -1 })

  // Filter out any deleted or non-scheduled streams
  const result = savedDocs
    .filter(doc => doc.streamId && (doc.streamId as any).status !== 'ended')
    .map(doc => doc.streamId)

  return result
}

const updateStreamInventory = async (
  streamId: string,
  sellerId: string,
  inventoryIds: string[],
): Promise<ILiveStream> => {
  if (!Types.ObjectId.isValid(streamId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Invalid Stream ID')
  }

  const stream = await LiveStream.findById(streamId)
  if (!stream) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Live stream session not found')
  }

  if (stream.sellerId.toString() !== sellerId) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      'Unauthorized: Only the stream host can update the inventory.',
    )
  }

  // Validate product IDs exist and are available (not sold/pending)
  const products = await Product.find({ _id: { $in: inventoryIds } })
  if (products.length !== inventoryIds.length) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'One or more invalid Product IDs provided.')
  }

  // Block sold or pending products from being listed in inventory
  const unavailableProducts = products.filter(p => p.status === 'sold' || p.status === 'pending')
  if (unavailableProducts.length > 0) {
    const titles = unavailableProducts.map(p => p.title).join(', ')
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `The following products are unavailable (sold or pending): ${titles}`,
    )
  }

  stream.inventoryIds = inventoryIds.map(id => new Types.ObjectId(id)) as any
  await stream.save()

  return (await LiveStream.findById(streamId).populate('inventoryIds')) as ILiveStream
}

const getStreamInventory = async (streamId: string) => {
  if (!Types.ObjectId.isValid(streamId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Invalid Stream ID')
  }

  const stream = await LiveStream.findById(streamId).populate('inventoryIds')
  if (!stream) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Live stream session not found')
  }

  return stream.inventoryIds || []
}

const checkoutReturnBase = () =>
  `${(process.env.SERVER_URL || 'http://localhost:5000').replace(/\/$/, '')}/api/v1/auctions/checkout`

/** Upper limit for a single bid, to stop typos like an extra zero or three. */
const MAX_BID = 1_000_000

// Auction clock rules. The server owns the clock: it closes every lot itself
// when the timer ends, and only accepts bids until then.
const BID_GRACE_MS = 500 // a bid sent at 0:00 still counts if it lands this soon after
const ANTI_SNIPE_MS = 10_000 // a bid with less than this left resets the clock to it
const EARLY_CLOSE_WAIT_MS = 5_000 // a host whose clock runs fast is held, not refused

const closeTimers = new Map<string, NodeJS.Timeout>()

/**
 * Close the lot when its timer runs out. Re-arms itself if a late bid moved
 * the end. Safe to run on several servers at once: completing is an atomic
 * claim, so only one of them charges the winner. The close sweeper stays as
 * the backstop after a restart.
 */
function scheduleAuctionClose(auctionItemId: string, endsAt: Date | string) {
  const existing = closeTimers.get(auctionItemId)
  if (existing) clearTimeout(existing)
  const delay = Math.max(0, new Date(endsAt).getTime() + BID_GRACE_MS + 50 - Date.now())
  if (!Number.isFinite(delay) || delay > 6 * 60 * 60 * 1000) return
  const timer = setTimeout(async () => {
    closeTimers.delete(auctionItemId)
    try {
      const item = await AuctionItem.findById(auctionItemId).select('status endsAt').lean()
      if (!item || item.status !== 'active') return
      if (item.endsAt && new Date(item.endsAt).getTime() + BID_GRACE_MS > Date.now()) {
        scheduleAuctionClose(auctionItemId, item.endsAt)
        return
      }
      await completeAuction(auctionItemId, 'admin')
      console.log(`[AuctionClose] Closed auction ${auctionItemId} on time`)
    } catch (err: any) {
      // No bids / reserve not met are recorded inside completeAuction.
      console.log(`[AuctionClose] ${auctionItemId}: ${err?.message}`)
    }
  }, delay)
  timer.unref?.()
  closeTimers.set(auctionItemId, timer)
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const quickStartAuctionItem = async (
  payload: {
    streamId: string
    productId: string
    startingBid?: number
    timerDuration?: number
    bidIncrement?: number
    suddenDeath?: boolean
    shippingWeight?: number
    packageType?: string
  },
  sellerId: string,
): Promise<IAuctionItem> => {
  const { streamId, productId, startingBid, timerDuration, bidIncrement, suddenDeath } = payload

  if (!Types.ObjectId.isValid(streamId) || !Types.ObjectId.isValid(productId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Invalid Stream ID or Product ID')
  }

  const stream = await LiveStream.findById(streamId)
  if (!stream) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Live stream session not found')
  }

  if (stream.sellerId.toString() !== sellerId) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      'Unauthorized: Only the stream host can launch active auctions.',
    )
  }

  const product = await Product.findById(productId)
  if (!product) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Product not found')
  }

  if (product.sellerId.toString() !== sellerId) {
    throw new ApiError(StatusCodes.FORBIDDEN, 'You can only auction your own items.')
  }

  if (product.status !== 'active' || (product.stock !== undefined && product.stock <= 0)) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      product.status === 'pending'
        ? 'This item is reserved in a pending trade or checkout.'
        : 'This item is sold out or unavailable.',
    )
  }

  // A sale needs somewhere to send the money. Without a Stripe account that
  // can take payments, the auction would run, someone would win, and then no
  // checkout could be created. Refuse up front with a reason the host can fix.
  const isTestEnv = process.env.TEST_MODE === 'true' && config.node_env !== 'production'
  if (!isTestEnv) {
    const payable = await MarketplaceCharge.findPayableConnectedAccount(sellerId)
    if (!payable) {
      throw new ApiError(
        StatusCodes.CONFLICT,
        'Finish setting up payouts before you auction: your Stripe account must be able to accept payments, or the winner cannot pay. Open Profile, then Seller status, to complete it.',
      )
    }
  }

  // The buyer pays for shipping with the win, priced from the seller's address.
  if (!(await ShippingServices.getShipFromAddress(sellerId))) {
    throw new ApiError(
      StatusCodes.CONFLICT,
      'Add the address you ship from before you auction, so shipping can be charged to the buyer. Open Profile, then Shipping address.',
    )
  }

  // One running auction per item at a time
  const running = await AuctionItem.exists({ productId: product._id, status: 'active' })
  if (running) {
    throw new ApiError(StatusCodes.CONFLICT, 'This item is already being auctioned.')
  }

  // Listings from before weights were asked for have none. The app and web ask
  // the host for it here. Older app versions cannot, so for them shipping
  // still falls back to DEFAULT_WEIGHT_LB rather than refusing the lot.
  if (!((product.shippingWeight || 0) > 0) && (payload.shippingWeight || 0) > 0) {
    const packageType = String(payload.packageType || '')
    await Product.updateOne(
      { _id: product._id },
      {
        $set: {
          shippingWeight: payload.shippingWeight,
          ...((PACKAGE_TYPES as readonly string[]).includes(packageType) &&
            packageType !== 'custom' && { packageType }),
        },
      },
    )
  }

  // The host chooses the bid step (e.g. $1, $5, $0.50); $1 if not given.
  const step = Math.round(Number(bidIncrement) * 100) / 100
  const increment = Number.isFinite(step) && step >= 0.01 ? Math.min(step, MAX_BID) : 1
  const auctionItem = await createAuctionItem({
    streamId: new Types.ObjectId(streamId) as any,
    productId: new Types.ObjectId(productId) as any,
    startingBid: startingBid ?? (product.startingBid || product.buyNowPrice || product.estValue || 0),
    timerDuration: timerDuration || 60,
    bidIncrement: increment,
    suddenDeath: suddenDeath === true,
  })

  return auctionItem
}

const getLiveStreams = async (
  status?: string,
  requestingUserId?: string,
  isCelebrity?: boolean,
): Promise<ILiveStream[]> => {
  const query: any = {}
  if (status) query.status = status
  if (typeof isCelebrity === 'boolean') query.isCelebrity = isCelebrity

  if (requestingUserId) {
    // 1. Users blocked by current user
    const user = await User.findById(requestingUserId).select('blockedUsers')
    const blockedByUser = user?.blockedUsers || []

    // 2. Users who blocked current user
    const usersWhoBlockedMe = await User.find({ blockedUsers: requestingUserId }).select('_id')
    const blockedByOthers = usersWhoBlockedMe.map(u => u._id)

    const allExcludedUsers = [...blockedByUser, ...blockedByOthers]
    if (allExcludedUsers.length > 0) {
      query.sellerId = { $nin: allExcludedUsers }
    }
  }

  return await LiveStream.find(query)
    .populate('sellerId', 'name fullName email image photo profile isCelebrity')
    .populate('pinnedProductId')
    .populate('inventoryIds')
    .sort({ isCelebrity: -1, createdAt: -1 })
    .limit(50)
    .lean() as unknown as ILiveStream[]
}

const createAuctionItem = async (
  payload: Partial<IAuctionItem> & { startingBid?: number },
): Promise<IAuctionItem> => {
  const { startingBid, ...rest } = payload
  const duration = rest.timerDuration || 60
  const endsAt = rest.endsAt || new Date(Date.now() + duration * 1000)

  const auction = await AuctionItem.create({
    ...rest,
    currentBid: startingBid ?? 0,
    status: 'active',
    endsAt,
  })

  // Update pinnedProductId on the LiveStream so viewers always see the current item
  if (rest.streamId && rest.productId) {
    await LiveStream.findByIdAndUpdate(rest.streamId, {
      pinnedProductId: rest.productId,
    })
  }

  // Populate product details for the socket payload
  const populatedAuction = await AuctionItem.findById(auction._id).populate('productId')

  // Broadcast to all viewers in the live stream room in real-time
  if (io && rest.streamId) {
    io.to(`stream:${rest.streamId.toString()}`).emit('new-auction-item', {
      streamId: rest.streamId.toString(),
      auctionItem: populatedAuction,
      serverNow: new Date(),
    })
  }

  // The server, not the host's phone, decides when the lot ends.
  scheduleAuctionClose(String(auction._id), endsAt)

  return (populatedAuction || auction) as IAuctionItem
}

const placeBidSecure = async (
  auctionItemId: string,
  bidderId: string,
  bidAmount?: number,
): Promise<IAuctionItem> => {
  if (!Types.ObjectId.isValid(auctionItemId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Invalid Auction Item ID')
  }

  const currentState = await AuctionItem.findById(auctionItemId).select('status currentBid highestBidderId endsAt streamId bidIncrement')
  if (!currentState) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Auction Item not found.')
  }

  if (currentState.status !== 'active') {
    throw new ApiError(StatusCodes.BAD_REQUEST, `Auction is not active. Current status: ${currentState.status}`)
  }

  // Timer ended: no more bids (a short grace for the network)
  if (currentState.endsAt && new Date(currentState.endsAt).getTime() + BID_GRACE_MS < Date.now()) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Bidding has closed for this item.')
  }

  // Check if either user has blocked the other
  const stream = await LiveStream.findById(currentState.streamId)
  if (stream && stream.sellerId.toString() === bidderId) {
    throw new ApiError(StatusCodes.FORBIDDEN, "You can't bid on your own auction.")
  }
  if (stream) {
    const isBlocked = await User.findOne({
      _id: { $in: [bidderId, stream.sellerId.toString()] },
      blockedUsers: { $in: [bidderId, stream.sellerId.toString()] },
    })
    if (isBlocked) {
      throw new ApiError(
        StatusCodes.FORBIDDEN,
        'Cannot place bid due to block restrictions.',
      )
    }
  }

  // Bid rules. The auction's own increment applies (default $1):
  //   first bid  → at least the starting bid;
  //   later bids → at least current bid + increment. Higher jumps are fine.
  // No amount sent means "the next bid" (quick bid / swipe).
  const increment = currentState.bidIncrement > 0 ? currentState.bidIncrement : 1
  const isFirstBid = !currentState.highestBidderId
  const minimumBid = isFirstBid
    ? Math.max(currentState.currentBid || 0, 1)
    : currentState.currentBid + increment
  const targetBidAmount =
    bidAmount === undefined || bidAmount === null ? minimumBid : Math.round(Number(bidAmount) * 100) / 100
  if (!Number.isFinite(targetBidAmount) || targetBidAmount <= 0 || targetBidAmount > MAX_BID) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Enter a valid bid amount.')
  }
  if (targetBidAmount < minimumBid) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `Bid must be at least $${minimumBid}.`,
    )
  }

  // 1. Atomic: only applies if, at write time, this bid still clears the
  //    rules above. Two buyers bidding at once can't both win, and a slower
  //    lower bid can't overwrite a higher one.
  //    The timer is checked in the same write, so a bid can never land on a
  //    lot that has already closed, and the anti-snipe extension is part of
  //    the same update: a bid with under ANTI_SNIPE_MS left resets the clock
  //    to ANTI_SNIPE_MS (never shortens it). Sudden-death lots never extend.
  const now = Date.now()
  const extendTo = new Date(now + ANTI_SNIPE_MS)
  const updatedAuction = await AuctionItem.findOneAndUpdate(
    {
      _id: new Types.ObjectId(auctionItemId),
      status: 'active',
      $and: [
        {
          $or: [
            { highestBidderId: null, currentBid: { $lte: targetBidAmount } },
            { highestBidderId: { $ne: null }, currentBid: { $lte: targetBidAmount - increment } },
          ],
        },
        { $or: [{ endsAt: null }, { endsAt: { $gt: new Date(now - BID_GRACE_MS) } }] },
      ],
    },
    [
      {
        $set: {
          currentBid: targetBidAmount,
          highestBidderId: new Types.ObjectId(bidderId),
          endsAt: {
            $cond: [
              { $or: [{ $eq: ['$suddenDeath', true] }, { $eq: [{ $ifNull: ['$endsAt', null] }, null] }] },
              '$endsAt',
              { $max: ['$endsAt', extendTo] },
            ],
          },
        },
      },
    ],
    { new: true },
  ).populate('productId')

  if (!updatedAuction) {
    const latest = await AuctionItem.findById(auctionItemId).select('status endsAt').lean()
    const closed =
      !latest ||
      latest.status !== 'active' ||
      (latest.endsAt && new Date(latest.endsAt).getTime() + BID_GRACE_MS < Date.now())
    throw new ApiError(
      closed ? StatusCodes.BAD_REQUEST : StatusCodes.CONFLICT,
      closed ? 'Bidding has closed for this item.' : 'Bid rejected: Someone placed a higher or equal bid first.',
    )
  }

  // 2. The server closes the lot when its (possibly extended) timer ends.
  if (updatedAuction.endsAt) scheduleAuctionClose(String(updatedAuction._id), updatedAuction.endsAt)

  // 3. Broadcast new-bid event to all stream room viewers
  if (io && updatedAuction.streamId) {
    const bidderInfo = await User.findById(bidderId).select(
      'name fullName email image photo',
    )
    io.to(`stream:${updatedAuction.streamId.toString()}`).emit('new-bid', {
      streamId: updatedAuction.streamId.toString(),
      auctionItemId: updatedAuction._id,
      currentBid: updatedAuction.currentBid,
      highestBidder: bidderInfo,
      endsAt: updatedAuction.endsAt,
      suddenDeath: Boolean((updatedAuction as any).suddenDeath),
      // The server's clock, so every screen counts down to the same moment.
      serverNow: new Date(),
    })
  }

  // Tell the bidder who just lost the lead, so they can bid again even if
  // they left the show.
  const previousBidder = currentState.highestBidderId?.toString()
  if (previousBidder && previousBidder !== String(bidderId)) {
    const title = (updatedAuction.productId as any)?.title
    notifyUser(
      previousBidder,
      "You've been outbid",
      `Someone bid $${updatedAuction.currentBid}${title ? ` on "${title}"` : ''}. Bid again before the timer ends.`,
      NotificationType.OUTBID,
      {
        streamId: updatedAuction.streamId?.toString(),
        auctionItemId: String(updatedAuction._id),
        currentBid: updatedAuction.currentBid,
      },
    )
  }

  return updatedAuction
}

// Get active auction items for a live stream
const getAuctionItemsByStream = async (streamId: string): Promise<IAuctionItem[]> => {
  if (!Types.ObjectId.isValid(streamId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Invalid Stream ID')
  }
  return await AuctionItem.find({ streamId: new Types.ObjectId(streamId) })
    .populate('productId')
    .sort({ createdAt: -1 })
}

const updateLiveStreamStatus = async (
  streamId: string,
  userId: string,
  userRole: string,
  status: 'scheduled' | 'live' | 'ended',
): Promise<ILiveStream> => {
  if (!Types.ObjectId.isValid(streamId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Invalid Stream ID')
  }

  const stream = await LiveStream.findById(streamId)
  if (!stream) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Live stream session not found')
  }

  // Authorize: Only the seller who owns the stream, or an admin/super_admin can update status
  if (
    userRole !== 'admin' &&
    userRole !== 'super_admin' &&
    stream.sellerId.toString() !== userId
  ) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      'Unauthorized: Only the stream host or administrators can change the stream status.',
    )
  }

  // Prevent reviving an already ended stream session
  if (stream.status === 'ended' && status !== 'ended') {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'This live stream has already ended and cannot be revived.',
    )
  }

  stream.status = status
  if (status === 'ended') {
    stream.endedAt = new Date()
  }
  await stream.save()

  if (status === 'live') {
    NotificationIntegration.onLiveStreamGoLive(
      stream.sellerId.toString(),
      streamId,
      stream.title
    ).catch(err => console.error('Failed to send go-live notification to followers:', err))
  } else if (status === 'ended') {
    const io = (global as any).io
    if (io) {
      io.to(`stream:${streamId}`).emit('stream-ended', { streamId, status: 'ended' })
    }
    // The show is over: settle any auction still open in it.
    closeOpenAuctions({ streamId }).catch(err =>
      console.error('Failed to close open auctions for ended stream:', err),
    )
  }

  return stream
}

/**
 * Closes auctions the host's app never closed. The app normally completes an
 * auction when its timer ends, but if the host ends the show early, loses
 * connection or backgrounds the app, the auction would stay "active" forever:
 * the winner is never charged or sent a payment link, and the item can't be
 * auctioned again. Pass a streamId to close everything open in that show
 * (it just ended); with no streamId, closes auctions whose timer ran out more
 * than `graceMs` ago.
 */
const STALE_AUCTION_MS = 30 * 60 * 1000

const closeOpenAuctions = async (opts: { streamId?: string; graceMs?: number } = {}) => {
  const filter: Record<string, unknown> = { status: 'active' }
  if (opts.streamId) {
    filter.streamId = new Types.ObjectId(opts.streamId)
  } else {
    // Long-forgotten auctions are not charged now: nobody expects a charge
    // for a show that ended long ago. They are marked failed instead.
    const staleBefore = new Date(Date.now() - STALE_AUCTION_MS)
    const stale = await AuctionItem.updateMany(
      { status: 'active', endsAt: { $ne: null, $lt: staleBefore } },
      { $set: { status: 'failed' } },
    )
    if (stale.modifiedCount) {
      console.log(`[AuctionClose] Marked ${stale.modifiedCount} long-expired auction(s) failed without charging`)
    }
    filter.endsAt = {
      $gte: staleBefore,
      $lt: new Date(Date.now() - (opts.graceMs ?? 5000)),
    }
  }
  const open = await AuctionItem.find(filter).select('_id').lean()
  for (const a of open) {
    try {
      await completeAuction(a._id.toString(), 'admin', { force: Boolean(opts.streamId) })
      console.log(`[AuctionClose] Closed auction ${a._id}`)
    } catch (err: any) {
      // No bids / reserve not met mark it failed inside completeAuction;
      // anything else is logged and retried on the next pass.
      console.log(`[AuctionClose] ${a._id}: ${err?.message}`)
    }
  }
}

// ── Complete auction + trigger winner Stripe checkout ────────────────────────────
const completeAuction = async (
  auctionItemId: string,
  requestingUserId: string,
  opts: { force?: boolean } = {},
): Promise<{ checkoutUrl: string; auctionItem: IAuctionItem }> => {
  if (!Types.ObjectId.isValid(auctionItemId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Invalid Auction Item ID')
  }

  // The lot ends on the server's clock, not the caller's. A host whose phone
  // runs a little fast is held until the real end rather than refused; one
  // that is far off is told the lot is still running (the server closes it).
  if (!opts.force) {
    const peek = await AuctionItem.findById(auctionItemId).select('status endsAt').lean()
    if (peek?.status === 'active' && peek.endsAt) {
      const wait = new Date(peek.endsAt).getTime() + BID_GRACE_MS - Date.now()
      if (wait > EARLY_CLOSE_WAIT_MS) {
        throw new ApiError(StatusCodes.CONFLICT, 'This lot is still running.')
      }
      if (wait > 0) await sleep(wait + 50)
    }
  }

  const auctionItem = (await AuctionItem.findById(auctionItemId)
    .populate('productId')
    .populate('streamId')) as any

  if (!auctionItem) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Auction item not found')
  }

  // Authorize FIRST (before any state change): only the stream host can complete
  const stream = auctionItem.streamId as any
  if (
    stream &&
    stream.sellerId.toString() !== requestingUserId &&
    requestingUserId !== 'admin'
  ) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      'Only the auction host can complete this auction.',
    )
  }

  // Already closed by the server's own timer (or a second tap): same answer
  // as the first close, so the host's screen does not show an error.
  if (auctionItem.status === 'completed') {
    return { checkoutUrl: '', auctionItem }
  }
  if (auctionItem.status !== 'active') {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      auctionItem.status === 'failed'
        ? 'Auction ended with no sale.'
        : `Auction cannot be completed. Current status: ${auctionItem.status}`,
    )
  }

  // Atomically claim the lot. The claim also fixes the result: bids are only
  // accepted while the lot is active and its timer has not run out, so the
  // winner and price read here are final. Reading them before the claim
  // could charge an outbid buyer the old price.
  const claimFilter: Record<string, unknown> = { _id: auctionItem._id, status: 'active' }
  if (!opts.force) {
    claimFilter.$or = [{ endsAt: null }, { endsAt: { $lte: new Date(Date.now() - BID_GRACE_MS) } }]
  }
  const claimed = await AuctionItem.findOneAndUpdate(
    claimFilter,
    { $set: { status: 'completed' } },
    { new: true },
  )
  if (!claimed) {
    const latest = await AuctionItem.findById(auctionItemId).select('status').lean()
    if (latest?.status === 'completed') return { checkoutUrl: '', auctionItem }
    throw new ApiError(
      StatusCodes.CONFLICT,
      latest?.status === 'active' ? 'This lot is still running.' : 'This auction is already being completed.',
    )
  }
  auctionItem.status = 'completed'
  auctionItem.currentBid = claimed.currentBid
  auctionItem.highestBidderId = claimed.highestBidderId
  auctionItem.endsAt = claimed.endsAt

  const product = auctionItem.productId as any
  const fail = async (message: string) => {
    await AuctionItem.updateOne({ _id: auctionItem._id, status: 'completed' }, { $set: { status: 'failed' } })
    auctionItem.status = 'failed'
    throw new ApiError(StatusCodes.BAD_REQUEST, message)
  }

  if (!auctionItem.highestBidderId) {
    await fail('Auction ended with no bids. Status set to failed.')
  }

  if (product.reservePrice && auctionItem.currentBid < product.reservePrice) {
    await fail(
      `Reserve price not met (current: $${auctionItem.currentBid}, reserve: $${product.reservePrice}). Auction failed.`,
    )
  }

  const auctionSellerId = stream?.sellerId?.toString() || ''
  const isTestEnv =
    process.env.TEST_MODE === 'true' && config.node_env !== 'production'
  const connectedAccountId =
    await MarketplaceCharge.findPayableConnectedAccount(auctionSellerId)
  if (!connectedAccountId && !isTestEnv) {
    // Put the lot back so it can be closed once payouts are set up (or
    // marked failed by the sweeper if they never are).
    await AuctionItem.updateOne({ _id: auctionItem._id, status: 'completed' }, { $set: { status: 'active' } })
    throw new ApiError(
      StatusCodes.CONFLICT,
      'The auction host must enable payments and payouts in Stripe before checkout.',
    )
  }

  // Get winner info
  const winner = await User.findById(auctionItem.highestBidderId)
  if (!winner) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Winner profile not found')
  }

  let isAutoPaid = false
  let autoPayFeeCents = 0
  let autoPayAccountId: string | undefined
  let autoPayMoney: Awaited<ReturnType<typeof orderMoneyFromIntent>> | null = null
  let paymentIntentId: string | undefined

  // Shipping is charged together with the bid. Without a complete saved
  // address it cannot be priced, so the winner enters one and pays in the app.
  const winnerAddress = savedDeliveryAddress(winner)
  let shippingQuote: { amount: number; service: string } | null = null
  if (hasDeliveryAddress(winnerAddress)) {
    shippingQuote = await ShippingServices.quoteShowWinShipping({
      sellerId: auctionSellerId,
      buyerId: auctionItem.highestBidderId.toString(),
      streamId: stream?._id?.toString(),
      product,
      address: winnerAddress,
    }).catch(err => {
      console.error(`[AuctionWin] No shipping price for ${auctionItemId}:`, err?.message)
      return null
    })
  }
  const shippingDue = shippingQuote?.amount || 0
  const totalDue = Math.round((auctionItem.currentBid + shippingDue) * 100) / 100

  // 1. Try automatic off-session charge if the winner has saved card details.
  //
  // STRIPE_CHARGE_MODEL decides who charges: the seller's account (the money is
  // then split right away through the application fee) or AREIS (the seller's
  // part is held until delivery). If the seller is not payout-ready the charge
  // is refused, and the winner falls through to the checkout session below.
  if (winner.stripeCustomerId && connectedAccountId && shippingQuote) {
    try {
      const charge = await chargeSavedCard({
        buyerId: auctionItem.highestBidderId.toString(),
        sellerId: auctionSellerId,
        itemSubtotal: auctionItem.currentBid,
        shipping: shippingDue,
        tax: 0,
        // One charge per lot, even if closing is retried.
        idempotencyKey: `auction-win-${auctionItemId}`,
        transferGroup: `areis_auction_${auctionItemId}`,
        metadata: {
          purchaseType: 'auction_win',
          productId: product._id.toString(),
          winnerId: auctionItem.highestBidderId.toString(),
          auctionItemId: auctionItemId,
        },
      })

      if (charge) {
        isAutoPaid = true
        paymentIntentId = charge.paymentIntentId
        autoPayFeeCents = charge.saleFeeAmount || 0
        autoPayAccountId = charge.stripeAccountId
        console.log(
          `[AUTO-PAY] Charge succeeded for Auction:${auctionItemId} on ${charge.stripeAccountId || 'AREIS'} (AREIS fee ${charge.saleFeeAmount}¢)`,
        )
        if (charge.intent) autoPayMoney = await orderMoneyFromIntent(charge.intent)
      }
    } catch (autoPayError) {
      console.error('[AUTO-PAY] Automatic charge failed. Falling back to checkout session:', autoPayError)
    }
  }

  // Sandbox Test Mode Bypass — ONLY when TEST_MODE=true is explicitly set AND
  // the server is not running in production. A missing saved card or a "test"
  // email no longer marks an order paid: those winners go to Stripe Checkout below.
  if (!isAutoPaid && isTestEnv) {
    isAutoPaid = true
    paymentIntentId = `pi_test_sandbox_${Date.now()}`
    console.log(`[SANDBOX] Test payment automatically confirmed for Auction:${auctionItemId}`)
  }

  // 2. If charged successfully, create the paid Order immediately
  if (isAutoPaid) {
    const orderPayload: any = {
      buyerId: auctionItem.highestBidderId,
      sellerId: stream?.sellerId,
      productId: product._id,
      streamId: stream?._id,
      isGiveaway: product.isGiveaway || false,
      spinWheelPrize: (auctionItem as any).spinWheelPrize,
      purchaseType: 'auction_win' as const,
      paymentStatus: 'paid' as const,
      deliveryStatus: 'pending' as const,
      shippingAddress: winnerAddress,
      ...(shippingQuote && { shippingService: shippingQuote.service }),
      paymentIntentId,
      // Where the charge lives, so a refund reverses it on the right account.
      stripeAccountId: autoPayAccountId,
      amountDetails: {
        itemSubtotal: auctionItem.currentBid,
        shipping: shippingDue,
        taxes: 0,
        processingFee: 0,
        charityContribution: 0,
        totalPaid: totalDue,
        platformFee: autoPayFeeCents / 100,
        shippingHeld: shippingDue,
        ...autoPayMoney?.amountDetails,
      },
      ...autoPayMoney?.order,
    }

    await initializeOrderShipping(orderPayload, product)

    const [order] = await Order.create([orderPayload])
    notifySellerOfNewOrder(order as any, product.title, product.images?.[0]).catch(err =>
      console.error('Auto-pay seller notify failed:', err),
    )
    SellerPayoutServices.releaseIfDue(String((order as any)._id)).catch(err =>
      console.error('Auto-pay payout check failed:', err),
    )

    // Record partner commission (50/50 split)
    PartnerService.recordCommissionForOrder({
      buyerId: auctionItem.highestBidderId.toString(),
      orderId: (order as any)._id.toString(),
      transactionAmount: auctionItem.currentBid,
    }).catch(err => console.error('Failed to record partner commission:', err))

    // Decrement product stock by 1; mark status as sold only when stock reaches 0
    const currentStock = typeof product.stock === 'number' ? product.stock : 1
    const newStock = Math.max(0, currentStock - 1)
    const newStatus = newStock > 0 ? 'active' : 'sold'
    await Product.findByIdAndUpdate(product._id, { status: newStatus, stock: newStock })

    // Mark auction completed
    auctionItem.status = 'completed'
    await auctionItem.save()

    // 1. Create order update message in chat
    try {
      const chat = await Chat.findOne({
        participants: { $all: [auctionItem.highestBidderId.toString(), stream.sellerId.toString()] },
      })
      if (chat) {
        await Message.create({
          chatId: chat._id,
          sender: auctionItem.highestBidderId,
          text: `🏆 Auction Won! Payment complete. Order #${(order as any)._id.toString().substring(0, 8).toUpperCase()} created.`,
          messageType: 'order_update',
          seen: false,
          metadata: { orderId: (order as any)._id.toString(), statusLabel: 'AUCTION WON 🏆' },
        })
      }
    } catch (chatError) {
      console.error('Failed to create auction win chat message:', chatError)
    }

    // 2. Notify seller via socket
    if (io && stream?.sellerId) {
      io.to(stream.sellerId.toString()).emit('auction-payment-received', {
        orderId: (order as any)._id.toString(),
        productId: product._id.toString(),
        message: 'Auction payment received! Order created.',
      })
    }

    // 3. Notify winner via socket
    if (io) {
      io.to(auctionItem.highestBidderId.toString()).emit('auction-won', {
        auctionItemId,
        productTitle: product.title,
        winningBid: auctionItem.currentBid,
        isAutoPaid: true,
        shippingAmount: shippingDue,
        totalAmount: totalDue,
        message: `🏆 Congratulations! You won the auction for ${product.title}. $${totalDue.toFixed(2)} was charged automatically (bid $${auctionItem.currentBid.toFixed(2)} + shipping $${shippingDue.toFixed(2)}).`,
      })
    }

    // 4. Send Push Notification to winner
    NotificationIntegration.onAuctionWon(
      auctionItem.highestBidderId,
      stream?.sellerId || '',
      product.title,
      auctionItem.currentBid,
      auctionItemId
    ).catch(err => console.error('Failed to send auction won push notification:', err))

    return { checkoutUrl: '', auctionItem }
  }

  const metadata = {
    purchaseType: 'auction_win',
    productId: product._id.toString(),
    sellerId: auctionSellerId,
    streamId: stream._id.toString(),
    winnerId: auctionItem.highestBidderId.toString(),
    auctionItemId,
    shippingCents: String(Math.round(shippingDue * 100)),
    shippingService: shippingQuote?.service || '',
  }
  const stripeSession = await (async () => {
    try {
      if (!winner.email) {
        throw new ApiError(StatusCodes.BAD_REQUEST, 'Winner email not found')
      }
      const fees = await MarketplaceCharge.getFeeSettings()
      const platformSale = usesPlatformCharge()
        ? await platformSaleData({
            buyerId: auctionItem.highestBidderId!.toString(),
            sellerId: auctionSellerId,
            itemSubtotal: auctionItem.currentBid,
            shipping: shippingDue,
            tax: 0,
            metadata,
            transferGroup: `areis_auction_${auctionItemId}`,
          })
        : null
      return await stripe.checkout.sessions.create({
          payment_method_types: ['card'],
          line_items: [
            {
              price_data: {
                currency: 'usd',
                product_data: {
                  name: `Auction Win: ${product.title}`,
                  description: `You won the auction! Highest bid: $${auctionItem.currentBid}`,
                },
                unit_amount: Math.round(auctionItem.currentBid * 100),
              },
              quantity: 1,
            },
            ...(shippingDue > 0
              ? [
                  {
                    price_data: {
                      currency: 'usd',
                      product_data: { name: 'Shipping (USPS)' },
                      unit_amount: Math.round(shippingDue * 100),
                    },
                    quantity: 1,
                  },
                ]
              : []),
          ],
          mode: 'payment',
          // Stripe only takes http(s); these pages send the buyer back into the app.
          success_url: `${checkoutReturnBase()}/return?session_id={CHECKOUT_SESSION_ID}`,
          cancel_url: `${checkoutReturnBase()}/cancel`,
          customer_email: winner.email,
          payment_intent_data: platformSale
            ? platformSale.intentData
            : {
                application_fee_amount:
                  MarketplaceCharge.calculateSaleFee(auctionItem.currentBid, fees) +
                  Math.round(shippingDue * 100),
              },
          metadata,
        }, {
          ...(!platformSale && { stripeAccount: connectedAccountId! }),
          idempotencyKey: `auction-winner-checkout-${auctionItemId}`,
        })
    } catch (error) {
      await AuctionItem.updateOne(
        { _id: auctionItem._id, status: 'completed' },
        { $set: { status: 'active' } },
      )
      throw error
    }
  })()

  // The link cannot take an address, so without a shipping price it would let
  // the buyer skip shipping. Then it is only kept for its 24-hour expiry, and
  // the winner pays in the app, which asks for the address first.
  const checkoutUrl = shippingQuote ? stripeSession.url || '' : ''

  // Reserve stock after Stripe creates a checkout session.
  const currentStock = typeof product.stock === 'number' ? product.stock : 1
  const newStock = Math.max(0, currentStock - 1)
  const newStatus = newStock > 0 ? 'active' : 'pending'
  await Product.findByIdAndUpdate(product._id, { status: newStatus, stock: newStock })

  // Create Payment record for tracking & webhook safety
  const paymentRecord = await Payment.create({
    userId: auctionItem.highestBidderId,
    userEmail: winner.email,
    amount: auctionItem.currentBid,
    currency: 'usd',
    paymentMethod: 'stripe',
    paymentIntentId: stripeSession.id,
    status: 'pending',
    metadata: {
      purchaseType: 'auction_win',
      productId: product._id.toString(),
      sellerId: stream?.sellerId?.toString() || '',
      winnerId: auctionItem.highestBidderId.toString(),
      auctionItemId: auctionItemId,
      checkoutSessionId: stripeSession.id,
      // Where the win was charged from; paying it later follows this, not the
      // setting of that day.
      ...(usesPlatformCharge()
        ? { chargeModel: 'separate_transfers' }
        : { chargeModel: 'direct', stripeAccountId: connectedAccountId }),
      checkoutNeedsAddress: !shippingQuote,
    },
  })

  // Notify winner via socket
  if (io) {
    io.to(auctionItem.highestBidderId.toString()).emit('auction-won', {
      auctionItemId,
      productTitle: product.title,
      winningBid: auctionItem.currentBid,
      checkoutUrl,
      ...(shippingQuote && { shippingAmount: shippingDue, totalAmount: totalDue }),
      // Lets the app pay in-app (PaymentSheet) instead of opening the link.
      paymentId: (paymentRecord as any)._id.toString(),
      message: `🏆 You won the auction for ${product.title}! Please complete your payment.`,
    })
  }

  // Send Push Notification to winner for manual checkout
  NotificationServices.createNotification({
    userId: auctionItem.highestBidderId.toString(),
    title: 'Auction won',
    content: `Congratulations! You won the auction for "${product.title}" for $${auctionItem.currentBid} plus shipping. Please complete your payment.`,
    type: NotificationType.AUCTION_WON,
    channel: NotificationChannel.PUSH,
    priority: NotificationPriority.HIGH,
    metadata: {
      sellerId: stream?.sellerId?.toString() || '',
      auctionItemId,
      bidAmount: auctionItem.currentBid.toString(),
    },
    actionUrl: checkoutUrl || `/orders/pay/${(paymentRecord as any)._id.toString()}`,
    actionText: 'Pay Now',
  }).catch(err => console.error('Failed to create manual payment auction won notification:', err))

  return { checkoutUrl, auctionItem }
}

const LIVE_ITEM_PLACEHOLDER_IMAGE =
  'https://images.unsplash.com/photo-1613771404784-3a5686aa2be3?q=80&w=800'

/** Accepts a category ObjectId or a category name; returns a valid id or null. */
const resolveCategoryId = async (input?: string): Promise<Types.ObjectId | null> => {
  if (input && Types.ObjectId.isValid(input)) {
    const byId = await Category.findById(input).select('_id')
    if (byId) return byId._id as Types.ObjectId
  }
  if (input) {
    const name = input.split('(')[0].trim()
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const byName = await Category.findOne({
      name: { $regex: `^${escaped}$`, $options: 'i' },
    }).select('_id')
    if (byName) return byName._id as Types.ObjectId
  }
  const other = await Category.findOne({ name: { $regex: '^Other', $options: 'i' } }).select('_id')
  return (other?._id as Types.ObjectId) || null
}

/** Maps grading labels (PSA 10, BGS 9.5, Raw…) onto the product condition enum. */
const normalizeCondition = (input?: string): string => {
  const allowed = ['Mint', 'Near Mint', 'Excellent', 'Good', 'Fair']
  if (!input) return 'Near Mint'
  const exact = allowed.find(c => c.toLowerCase() === input.trim().toLowerCase())
  if (exact) return exact
  const grade = parseFloat(input.replace(/[^0-9.]/g, ''))
  if (!isNaN(grade)) {
    if (grade >= 9.5) return 'Mint'
    if (grade >= 8) return 'Near Mint'
    if (grade >= 6) return 'Excellent'
    if (grade >= 4) return 'Good'
    return 'Fair'
  }
  return 'Near Mint'
}

const addStreamInventoryItem = async (
  streamId: string,
  sellerId: string,
  payload: {
    productId?: string
    title?: string
    buyNowPrice?: number
    startingBid?: number
    category?: string
    condition?: string
    isGiveaway?: boolean
    images?: string[]
    /** Pounds, packed. */
    shippingWeight?: number
    packageType?: string
  },
) => {
  if (!Types.ObjectId.isValid(streamId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Invalid Stream ID')
  }
  const stream = await LiveStream.findById(streamId)
  if (!stream) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Live stream session not found')
  }
  if (stream.sellerId.toString() !== sellerId) {
    throw new ApiError(StatusCodes.FORBIDDEN, 'Unauthorized: Only the stream host can add items')
  }

  let productId = payload.productId
  let product: any = null

  if (stream.status === 'ended') {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'This live show has already ended.')
  }

  if (productId) {
    if (!Types.ObjectId.isValid(productId)) {
      throw new ApiError(StatusCodes.BAD_REQUEST, 'Invalid Product ID')
    }
    product = await Product.findById(productId)
    if (!product) {
      throw new ApiError(StatusCodes.NOT_FOUND, 'Product not found')
    }
    if (product.sellerId.toString() !== sellerId) {
      throw new ApiError(StatusCodes.FORBIDDEN, 'You can only add your own items to your show.')
    }
    if (product.status === 'sold' || product.status === 'pending') {
      throw new ApiError(StatusCodes.BAD_REQUEST, 'This item is already sold or reserved.')
    }
    if (payload.isGiveaway !== undefined && product.isGiveaway !== payload.isGiveaway) {
      product.isGiveaway = payload.isGiveaway
      await product.save()
    }
  } else if (payload.title) {
    // Create new product on-the-fly without leaving stream
    const categoryId = await resolveCategoryId(payload.category)
    if (!categoryId) {
      throw new ApiError(StatusCodes.BAD_REQUEST, 'Please choose a valid category.')
    }
    const price = Number(payload.buyNowPrice || payload.startingBid || 0)
    const weight = Number(payload.shippingWeight)
    product = await Product.create({
      sellerId: new Types.ObjectId(sellerId),
      title: payload.title,
      buyNowPrice: price,
      startingBid: Number(payload.startingBid || payload.buyNowPrice || 0),
      estValue: price,
      category: categoryId,
      condition: normalizeCondition(payload.condition),
      allowTrade: false,
      isGiveaway: payload.isGiveaway || false,
      ...(weight > 0 && Number.isFinite(weight) && { shippingWeight: weight }),
      ...((PACKAGE_TYPES as readonly string[]).includes(String(payload.packageType)) &&
        payload.packageType !== 'custom' && { packageType: payload.packageType }),
      status: 'active',
      images:
        payload.images && payload.images.length
          ? payload.images
          : [LIVE_ITEM_PLACEHOLDER_IMAGE],
      description: payload.isGiveaway ? 'Live Stream Giveaway Item' : 'Live Stream Item',
    })
    productId = product._id.toString()
  } else {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Either productId or item title is required')
  }

  // Append to stream inventory if not already present
  const existingIds = (stream.inventoryIds || []).map(id => id.toString())
  if (productId && !existingIds.includes(productId)) {
    stream.inventoryIds = [...(stream.inventoryIds || []), new Types.ObjectId(productId) as any]
    await stream.save()
  }

  // Real-time broadcast to all viewers in the stream room
  io.to(`stream:${streamId}`).emit('stream-inventory-item-added', {
    streamId,
    product,
    isGiveaway: payload.isGiveaway || false,
  })

  return product
}

const attachSpinWheelPrize = async (
  streamId: string,
  sellerId: string,
  payload: {
    itemName: string
    auctionItemId?: string
    buyerId?: string
  },
) => {
  if (!Types.ObjectId.isValid(streamId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Invalid Stream ID')
  }
  const stream = await LiveStream.findById(streamId)
  if (!stream) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Live stream session not found')
  }
  if (stream.sellerId.toString() !== sellerId) {
    throw new ApiError(StatusCodes.FORBIDDEN, 'Unauthorized: Only host can attach spin prizes')
  }

  const { itemName, auctionItemId, buyerId } = payload
  if (!itemName) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Item name is required for spin prize')
  }

  let updatedAuctionItem: any = null
  let updatedOrder: any = null

  // 1. Update AuctionItem
  if (auctionItemId && Types.ObjectId.isValid(auctionItemId)) {
    updatedAuctionItem = await AuctionItem.findByIdAndUpdate(
      auctionItemId,
      { spinWheelPrize: itemName },
      { new: true },
    )
  } else {
    updatedAuctionItem = await AuctionItem.findOneAndUpdate(
      { streamId: new Types.ObjectId(streamId) },
      { spinWheelPrize: itemName },
      { sort: { updatedAt: -1 }, new: true },
    )
  }

  // 2. Attach to Buyer's Order if exists
  const targetBuyerId = buyerId || updatedAuctionItem?.highestBidderId
  if (targetBuyerId && Types.ObjectId.isValid(targetBuyerId)) {
    updatedOrder = await Order.findOneAndUpdate(
      {
        buyerId: new Types.ObjectId(targetBuyerId),
        sellerId: new Types.ObjectId(sellerId),
      },
      { spinWheelPrize: itemName },
      { sort: { createdAt: -1 }, new: true },
    )
  }

  // Broadcast to room
  io.to(`stream:${streamId}`).emit('spin-prize-attached', {
    streamId,
    itemName,
    buyerId: targetBuyerId,
    auctionItemId: updatedAuctionItem?._id,
  })

  return {
    streamId,
    itemName,
    buyerId: targetBuyerId,
    auctionItem: updatedAuctionItem,
    order: updatedOrder,
  }
}

const runStreamGiveawayItem = async (
  streamId: string,
  sellerId: string,
  payload: {
    itemTitle: string
    productId?: string
    itemImage?: string
  },
) => {
  if (!Types.ObjectId.isValid(streamId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Invalid Stream ID')
  }
  const stream = await LiveStream.findById(streamId)
  if (!stream) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Live stream session not found')
  }
  if (stream.sellerId.toString() !== sellerId) {
    throw new ApiError(StatusCodes.FORBIDDEN, 'Unauthorized: Only host can run giveaways')
  }

  if (stream.status !== 'live') {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Giveaways can only run during a live show.')
  }

  // The prize must be the host's own, still-available item
  let giveawayProduct: any = null
  if (payload.productId) {
    if (!Types.ObjectId.isValid(payload.productId)) {
      throw new ApiError(StatusCodes.BAD_REQUEST, 'Invalid Product ID')
    }
    giveawayProduct = await Product.findById(payload.productId)
    if (!giveawayProduct || giveawayProduct.sellerId.toString() !== sellerId) {
      throw new ApiError(StatusCodes.FORBIDDEN, 'You can only give away your own items.')
    }
    if (giveawayProduct.status !== 'active' || (giveawayProduct.stock ?? 1) <= 0) {
      throw new ApiError(StatusCodes.BAD_REQUEST, 'This item is no longer available.')
    }
  }

  // Draw from signed-in viewers currently watching THIS show (not a global pool)
  const room = `stream:${streamId}`
  const sockets = io ? await io.in(room).fetchSockets() : []
  const eligible = Array.from(
    new Set(
      sockets
        .map(s => (s.data?.userId as string | undefined))
        .filter((id): id is string => !!id && id !== sellerId),
    ),
  )
  if (eligible.length === 0) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'No signed-in viewers are watching right now. Try again when viewers join.',
    )
  }
  const winnerId = eligible[crypto.randomInt(eligible.length)]
  const winnerUser = await User.findById(winnerId)
  if (!winnerUser) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Winner profile not found.')
  }
  const winnerData = {
    id: winnerUser._id.toString(),
    name: (winnerUser as any).fullName || winnerUser.name || 'Lucky Viewer',
  }

  // $0 order so the winner's prize ships like any purchase
  let giveawayOrder: any = null
  if (giveawayProduct) {
    try {
      giveawayOrder = await awardGiveawayPrize({
        streamId: stream._id as any,
        sellerId: stream.sellerId as any,
        product: giveawayProduct,
        winner: winnerUser,
        title: payload.itemTitle,
      })
      const newStock = Math.max(0, (giveawayProduct.stock ?? 1) - 1)
      await Product.findByIdAndUpdate(giveawayProduct._id, {
        stock: newStock,
        status: newStock > 0 ? 'active' : 'sold',
      })
    } catch (orderErr) {
      console.error('Failed to create giveaway order:', orderErr)
    }
  }

  io.to(room).emit('giveaway-winner', {
    streamId,
    prizeName: payload.itemTitle,
    itemImage: payload.itemImage,
    productId: payload.productId,
    winner: winnerData,
    winnerName: winnerData.name,
    buyerId: winnerData.id,
    timestamp: new Date(),
  })
  if (!giveawayOrder) {
    io.to(winnerData.id).emit('giveaway-won', {
      streamId,
      prizeName: payload.itemTitle,
      orderId: null,
      needsAddress: false,
    })
  }

  return {
    streamId,
    prizeTitle: payload.itemTitle,
    productId: payload.productId,
    itemImage: payload.itemImage,
    winner: winnerData,
    eligibleViewers: eligible.length,
    order: giveawayOrder,
  }
}

// UPDATE 3: Spin Wheel / Randomizer (Server-decided with strict 4 items maximum limit)
const spinWheel = async (
  streamId: string,
  sellerId: string,
  payload: {
    items: string[]
    orderId?: string
    buyerId?: string
  },
) => {
  if (!Types.ObjectId.isValid(streamId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Invalid Stream ID')
  }
  const stream = await LiveStream.findById(streamId)
  if (!stream) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Live stream session not found')
  }
  if (stream.sellerId.toString() !== sellerId) {
    throw new ApiError(StatusCodes.FORBIDDEN, 'Unauthorized: Only the host can spin the wheel')
  }

  const rawItems = payload.items || []
  const items = rawItems
    .map((item: any) => (typeof item === 'string' ? item.trim() : ''))
    .filter((item: string) => item.length > 0)

  // Enforce limit of 4 items strictly in backend validation
  if (items.length < 2) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Spin wheel requires at least 2 items.')
  }
  if (items.length > 4) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Spin wheel allows a maximum of 4 items.')
  }

  // Server-side authoritative RNG decision (so outcome cannot be manipulated on client)
  const winningIndex = Math.floor(Math.random() * items.length)
  const winningItem = items[winningIndex]

  // Persist winning prize on Buyer's Order if orderId or buyerId provided
  let updatedOrder: any = null
  if (payload.orderId && Types.ObjectId.isValid(payload.orderId)) {
    // Only this seller's own order can receive the prize
    updatedOrder = await Order.findOneAndUpdate(
      { _id: payload.orderId, sellerId: new Types.ObjectId(sellerId) },
      { spinWheelPrize: winningItem },
      { new: true },
    )
  } else if (payload.buyerId && Types.ObjectId.isValid(payload.buyerId)) {
    // Attach to the buyer's order from THIS show (not any older order)
    updatedOrder = await Order.findOneAndUpdate(
      {
        buyerId: new Types.ObjectId(payload.buyerId),
        sellerId: new Types.ObjectId(sellerId),
        streamId: new Types.ObjectId(streamId),
      },
      { spinWheelPrize: winningItem },
      { sort: { createdAt: -1 }, new: true },
    )
    if (!updatedOrder) {
      // Order not created yet (checkout pending): store it on the buyer's
      // winning auction item; it is copied into the order when it's created.
      await AuctionItem.findOneAndUpdate(
        {
          streamId: new Types.ObjectId(streamId),
          highestBidderId: new Types.ObjectId(payload.buyerId),
        },
        { spinWheelPrize: winningItem },
        { sort: { updatedAt: -1 } },
      )
    }
  }

  // Broadcast real-time spin result to both host and viewers
  const spinResultPayload = {
    streamId,
    items,
    winningIndex,
    winningItem,
    orderId: payload.orderId || updatedOrder?._id?.toString(),
    buyerId: payload.buyerId || updatedOrder?.buyerId?.toString(),
    timestamp: new Date(),
  }

  if (io) {
    io.to(`stream:${streamId}`).emit('spin-wheel:result', spinResultPayload)
    io.to(streamId).emit('spin-wheel:result', spinResultPayload)
  }

  return {
    streamId,
    items,
    winningIndex,
    winningItem,
    orderId: payload.orderId || updatedOrder?._id,
    order: updatedOrder,
  }
}

// UPDATE 4: Real-time Live Sales View for Seller during show
const getStreamSales = async (streamId: string, sellerId?: string) => {
  if (!Types.ObjectId.isValid(streamId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Invalid Stream ID')
  }
  const stream = await LiveStream.findById(streamId)
  if (!stream) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Live stream session not found')
  }

  const query: any = { streamId: stream._id }
  if (sellerId) {
    query.sellerId = new Types.ObjectId(sellerId)
  }

  const orders = await Order.find(query)
    .populate('buyerId', 'name fullName email image photo profile')
    .populate('productId', 'title images price startingBid buyNowPrice isGiveaway')
    .sort({ createdAt: -1 })
    .lean()

  const totalRevenue = orders.reduce(
    (acc, curr) => acc + (curr.amountDetails?.totalPaid || curr.amountDetails?.itemSubtotal || 0),
    0,
  )
  const paidOrders = orders.filter(o => o.paymentStatus === 'paid').length

  return {
    streamId,
    totalOrders: orders.length,
    paidOrders,
    totalRevenue: Number(totalRevenue.toFixed(2)),
    orders: orders.map(o => ({
      _id: o._id,
      orderId: o._id,
      buyer: o.buyerId,
      product: o.productId,
      amount: o.amountDetails?.totalPaid || o.amountDetails?.itemSubtotal || 0,
      paymentStatus: o.paymentStatus,
      deliveryStatus: o.deliveryStatus,
      spinWheelPrize: o.spinWheelPrize || null,
      isGiveaway: o.isGiveaway || false,
      shippingLabelUrl: o.shippingLabelUrl || null,
      trackingNumber: o.trackingDetails?.trackingNumber || null,
      carrier: o.trackingDetails?.carrier || 'USPS',
      createdAt: o.createdAt,
    })),
  }
}

// UPDATE 6: Post-show Summary Screen Data & Shipping Labels
const getCompletedShowsForShipping = async (sellerId: string) =>
  LiveStream.find({ sellerId, status: 'ended' })
    .select('title endedAt')
    .sort({ endedAt: -1, _id: -1 })
    .lean()

const getShowShipments = async (streamId: string, sellerId: string) => {
  if (!Types.ObjectId.isValid(streamId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Invalid show ID.')
  }
  const show = await LiveStream.findOne({ _id: streamId, sellerId, status: 'ended' })
    .select('title endedAt')
    .lean()
  if (!show) throw new ApiError(StatusCodes.NOT_FOUND, 'Completed show not found.')

  const orders = await Order.find({
    streamId: show._id,
    sellerId,
    paymentStatus: 'paid',
    deliveryStatus: { $ne: 'cancelled' },
  })
    .populate('buyerId', 'fullName name')
    .populate('productId', 'title description')
    .sort({ createdAt: 1, _id: 1 })
    .lean()

  const groups = new Map<string, typeof orders>()
  for (const order of orders) {
    const buyer = order.buyerId as any
    const buyerId = String(buyer?._id ?? buyer ?? order._id)
    const items = groups.get(buyerId)
    if (items) items.push(order)
    else groups.set(buyerId, [order])
  }
  return {
    show,
    shipments: [...groups.values()].map(items => {
      const root = items.find(order => order.shippingLabelUrl && !order.bundledWithOrderId) ?? items[0]
      const buyer = root.buyerId as any
      return {
        orderId: root._id,
        buyerName: buyer?.fullName || buyer?.name || 'Buyer',
        labelUrl: root.shippingLabelUrl,
        trackingNumber: root.trackingDetails?.trackingNumber,
        deliveryStatus: root.deliveryStatus,
        // No order in the box has a real address yet (a giveaway the winner
        // has not filled in): the label waits for the buyer.
        needsAddress: !items.some(order => hasDeliveryAddress(order.shippingAddress)),
        total: items.reduce((sum, order) => sum + Math.round((order.amountDetails?.totalPaid || 0) * 100), 0) / 100,
        items: items.map(order => {
          const product = order.productId as any
          return {
            id: order._id,
            title: product?.title || 'Item',
            description: product?.description,
            soldPrice: order.amountDetails?.itemSubtotal || 0,
          }
        }),
      }
    }),
  }
}

const getStreamSummary = async (streamId: string, sellerId?: string) => {
  if (!Types.ObjectId.isValid(streamId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Invalid Stream ID')
  }
  const stream = await LiveStream.findById(streamId).populate('sellerId', 'name fullName email')
  if (!stream) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Live stream not found')
  }

  const salesData = await getStreamSales(streamId, sellerId)

  // Extract shipping labels ready for printing
  const labels = salesData.orders
    .filter(o => o.shippingLabelUrl)
    .map(o => ({
      orderId: o._id,
      buyerName: (o.buyer as any)?.fullName || (o.buyer as any)?.name || 'Valued Customer',
      productTitle: (o.product as any)?.title || 'Auction Item',
      trackingNumber: o.trackingNumber,
      carrier: o.carrier,
      shippingLabelUrl: o.shippingLabelUrl,
    }))

  return {
    stream: {
      id: stream._id,
      title: stream.title,
      status: stream.status,
      startedAt: stream.startedAt || stream.createdAt,
      endedAt: (stream as any).endedAt || new Date(),
    },
    metrics: {
      totalItemsSold: salesData.totalOrders,
      paidOrders: salesData.paidOrders,
      totalRevenue: salesData.totalRevenue,
    },
    orders: salesData.orders,
    labels,
  }
}

/**
 * Admin view of one show: what the host had ready, what was auctioned and
 * to whom, which giveaways and spin prizes went out, and the tips received.
 */
const getStreamAdminOverview = async (streamId: string) => {
  if (!Types.ObjectId.isValid(streamId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Invalid Stream ID')
  }
  const stream = await LiveStream.findById(streamId)
    .populate('sellerId', 'name fullName email')
    .populate('inventoryIds', 'title images price stock status isGiveaway')
    .lean()
  if (!stream) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Live stream not found')
  }

  const [sales, auctionItems, tips] = await Promise.all([
    getStreamSales(streamId),
    AuctionItem.find({ streamId })
      .populate('productId', 'title images isGiveaway')
      .populate('highestBidderId', 'name fullName')
      .sort({ createdAt: 1 })
      .lean(),
    Tip.find({ streamId, status: 'succeeded' }).sort({ createdAt: -1 }).lean(),
  ])

  const giveaways = sales.orders.filter(o => o.isGiveaway)
  const spinPrizes = sales.orders.filter(o => o.spinWheelPrize)
  const tipTotal = tips.reduce((sum, t) => sum + (t.amount || 0), 0)

  return {
    stream: {
      id: stream._id,
      title: stream.title,
      status: stream.status,
      host: stream.sellerId,
      startedAt: (stream as any).startedAt || null,
      endedAt: (stream as any).endedAt || null,
      viewersCount: (stream as any).viewersCount ?? 0,
    },
    metrics: {
      inventoryCount: ((stream as any).inventoryIds || []).length,
      auctionItems: auctionItems.length,
      orders: sales.totalOrders,
      revenue: sales.totalRevenue,
      giveaways: giveaways.length,
      spinPrizes: spinPrizes.length,
      tips: tips.length,
      tipTotal: Number(tipTotal.toFixed(2)),
    },
    inventory: (stream as any).inventoryIds || [],
    auctionItems,
    giveaways,
    spinPrizes,
    tips,
  }
}

export const AuctionServices = {
  getStreamAdminOverview,
  closeOpenAuctions,
  generateAgoraToken,
  createLiveStream,
  startScheduledStream,
  toggleBookmarkShow,
  getSavedShows,
  updateStreamInventory,
  getStreamInventory,
  quickStartAuctionItem,
  getLiveStreams,
  createAuctionItem,
  getAuctionItemsByStream,
  placeBidSecure,
  updateLiveStreamStatus,
  completeAuction,
  addStreamInventoryItem,
  attachSpinWheelPrize,
  runStreamGiveawayItem,
  spinWheel,
  getStreamSales,
  getStreamSummary,
  getCompletedShowsForShipping,
  getShowShipments,
}
