import { Request, Response } from 'express'
import { StatusCodes } from 'http-status-codes'
import { AuctionServices } from './auction.service'
import { AuctionPaymentServices } from './auctionPayment.service'
import { AuctionWinIntentServices } from './auctionWinIntent.service'
import { StreamGiveawayServices } from './streamGiveaway.service'
import { ShippingServices } from '../shipping/shipping.service'
import { renderAppBounce } from '../../../helpers/appBounce'
import catchAsync from '../../../shared/catchAsync'
import sendResponse from '../../../shared/sendResponse'
import ApiError from '../../../errors/ApiError'
import { JwtPayload, Secret } from 'jsonwebtoken'
import { io } from '../../../server'
import { jwtHelper } from '../../../helpers/jwtHelper'
import config from '../../../config'

const generateAgoraToken = catchAsync(async (req: Request, res: Response) => {
  const channelName = req.query.channelName as string
  const uid = req.query.uid ? Number(req.query.uid) : 0
  const role = (req.query.role as 'publisher' | 'subscriber') || 'subscriber'

  if (!channelName) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'channelName is required as query parameter.',
    )
  }

  const user = req.user as JwtPayload

  const result = await AuctionServices.generateAgoraToken(
    channelName,
    uid,
    role,
    user?.userId as string,
  )
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Agora token generated successfully.',
    data: result,
  })
})

const createLiveStream = catchAsync(async (req: Request, res: Response) => {
  const user = req.user as JwtPayload
  // sellerId always comes from authenticated user, never from body
  const payload = { ...req.body, sellerId: user.userId }
  const result = await AuctionServices.createLiveStream(payload)
  sendResponse(res, {
    statusCode: StatusCodes.CREATED,
    success: true,
    message: 'Live stream session initialized successfully.',
    data: result,
  })
})

const getLiveStreams = catchAsync(async (req: Request, res: Response) => {
  const status = req.query.status as string
  const isCelebrity =
    req.query.isCelebrity === 'true'
      ? true
      : req.query.isCelebrity === 'false'
        ? false
        : undefined
  
  let userId: string | undefined
  const tokenWithBearer = req.headers.authorization
  if (tokenWithBearer && tokenWithBearer.startsWith('Bearer')) {
    const token = tokenWithBearer.split(' ')[1]
    try {
      const decoded = jwtHelper.verifyToken(
        token,
        config.jwt.jwt_secret as Secret,
      ) as any
      userId = decoded.userId || decoded.authId
    } catch (e) {
      // Ignore token verification errors since this endpoint is public
    }
  }

  const result = await AuctionServices.getLiveStreams(status, userId, isCelebrity)
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Live streams fetched successfully.',
    data: result,
  })
})

const createAuctionItem = catchAsync(async (req: Request, res: Response) => {
  const user = req.user as JwtPayload

  // sellerId always comes from authenticated user — use quickStartAuctionItem for ownership validation
  const result = await AuctionServices.quickStartAuctionItem(
    {
      streamId: req.body.streamId,
      productId: req.body.productId,
      startingBid: req.body.startingBid,
      timerDuration: req.body.timerDuration,
      bidIncrement: req.body.bidIncrement,
      suddenDeath: req.body.suddenDeath === true,
      shippingWeight: req.body.shippingWeight,
      packageType: req.body.packageType,
    },
    user.userId,
  )

  // Broadcast to all viewers in the stream room so they get the auctionItemId instantly
  if (io && result.streamId) {
    io.to(`stream:${result.streamId.toString()}`).emit('auction-item-started', {
      auctionItemId: result._id,
      streamId: result.streamId,
      currentBid: result.currentBid,
      bidIncrement: result.bidIncrement,
      endsAt: result.endsAt,
      suddenDeath: Boolean((result as any).suddenDeath),
      product: result.productId,
      serverNow: new Date(),
    })
  }

  sendResponse(res, {
    statusCode: StatusCodes.CREATED,
    success: true,
    message: 'Auction item registered successfully.',
    data: result,
  })
})

const getAuctionItemsByStream = catchAsync(async (req: Request, res: Response) => {
  const { streamId } = req.params
  const result = await AuctionServices.getAuctionItemsByStream(streamId)
  const serverNow = new Date()
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Auction items fetched successfully.',
    // The server's clock, so every phone counts down to the same moment.
    data: result.map(item => ({ ...(item as any).toObject(), serverNow })),
  })
})

const placeBidSecure = catchAsync(async (req: Request, res: Response) => {
  const user = req.user as JwtPayload
  const { auctionItemId, bidAmount } = req.body
  // bidderId always from authenticated user
  const result = await AuctionServices.placeBidSecure(
    auctionItemId,
    user.userId,
    bidAmount,
  )
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Bid placed successfully.',
    data: result,
  })
})

const updateLiveStreamStatus = catchAsync(async (req: Request, res: Response) => {
  const { streamId } = req.params
  const { status } = req.body
  const user = req.user as JwtPayload

  const result = await AuctionServices.updateLiveStreamStatus(
    streamId,
    user.userId,
    user.role,
    status,
  )

  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Live stream status updated successfully.',
    data: result,
  })
})

const startScheduledStream = catchAsync(async (req: Request, res: Response) => {
  const { streamId } = req.params
  const user = req.user as JwtPayload
  const result = await AuctionServices.startScheduledStream(streamId, user.userId)
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Scheduled show started successfully.',
    data: result,
  })
})

const toggleBookmarkShow = catchAsync(async (req: Request, res: Response) => {
  const { streamId } = req.params
  const user = req.user as JwtPayload
  const result = await AuctionServices.toggleBookmarkShow(user.userId, streamId)
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: result.isBookmarked
      ? 'Show bookmarked successfully.'
      : 'Show bookmark removed.',
    data: result,
  })
})

const getSavedShows = catchAsync(async (req: Request, res: Response) => {
  const user = req.user as JwtPayload
  const result = await AuctionServices.getSavedShows(user.userId)
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Saved shows retrieved successfully.',
    data: result,
  })
})

const updateStreamInventory = catchAsync(async (req: Request, res: Response) => {
  const { streamId } = req.params
  const { inventoryIds } = req.body
  const user = req.user as JwtPayload

  const result = await AuctionServices.updateStreamInventory(
    streamId,
    user.userId,
    inventoryIds,
  )

  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Stream inventory updated successfully.',
    data: result,
  })
})

const getStreamInventory = catchAsync(async (req: Request, res: Response) => {
  const { streamId } = req.params
  const result = await AuctionServices.getStreamInventory(streamId)

  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Stream inventory products retrieved successfully.',
    data: result,
  })
})

const quickStartAuctionItem = catchAsync(async (req: Request, res: Response) => {
  const user = req.user as JwtPayload
  const result = await AuctionServices.quickStartAuctionItem(req.body, user.userId)

  sendResponse(res, {
    statusCode: StatusCodes.CREATED,
    success: true,
    message: 'Active auction launched successfully.',
    data: result,
  })
})

const completeAuction = catchAsync(async (req: Request, res: Response) => {
  const user = req.user as JwtPayload
  const { id } = req.params
  const result = await AuctionServices.completeAuction(id, user.userId)
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Auction completed. Winner has been notified for payment.',
    data: result,
  })
})

const addStreamInventoryItem = catchAsync(async (req: Request, res: Response) => {
  const user = req.user as JwtPayload
  const { streamId } = req.params
  const result = await AuctionServices.addStreamInventoryItem(streamId, user.userId, req.body)
  sendResponse(res, {
    statusCode: StatusCodes.CREATED,
    success: true,
    message: 'Item added to live stream inventory successfully.',
    data: result,
  })
})

const attachSpinWheelPrize = catchAsync(async (req: Request, res: Response) => {
  const user = req.user as JwtPayload
  const { streamId } = req.params
  const result = await AuctionServices.attachSpinWheelPrize(streamId, user.userId, req.body)
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Spin wheel prize attached to order successfully.',
    data: result,
  })
})

const runStreamGiveawayItem = catchAsync(async (req: Request, res: Response) => {
  const user = req.user as JwtPayload
  const { streamId } = req.params
  const result = await AuctionServices.runStreamGiveawayItem(streamId, user.userId, req.body)
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Stream giveaway item drawn successfully.',
    data: result,
  })
})

/** The signed-in user on a route that guests may also use. */
const optionalUserId = (req: Request): string | undefined => {
  const header = req.headers.authorization
  if (!header?.startsWith('Bearer ')) return undefined
  try {
    const decoded = jwtHelper.verifyToken(
      header.split(' ')[1],
      config.jwt.jwt_secret as Secret,
    ) as any
    return decoded.userId || decoded.authId
  } catch {
    return undefined
  }
}

const startGiveaway = catchAsync(async (req: Request, res: Response) => {
  const user = req.user as JwtPayload
  const data = await StreamGiveawayServices.startGiveaway(
    req.params.streamId,
    String(user.userId),
    { productId: req.body?.productId, durationSeconds: req.body?.durationSeconds },
  )
  sendResponse(res, { statusCode: StatusCodes.CREATED, success: true, message: 'Giveaway started.', data })
})

const getCurrentGiveaway = catchAsync(async (req: Request, res: Response) => {
  const data = await StreamGiveawayServices.getCurrentGiveaway(req.params.streamId, optionalUserId(req))
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: data ? 'Giveaway is open.' : 'No giveaway is running.',
    data,
  })
})

const joinGiveaway = catchAsync(async (req: Request, res: Response) => {
  const user = req.user as JwtPayload
  const data = await StreamGiveawayServices.joinGiveaway(
    req.params.streamId,
    req.params.giveawayId,
    String(user.userId),
  )
  sendResponse(res, { statusCode: StatusCodes.OK, success: true, message: "You're in!", data })
})

const drawGiveaway = catchAsync(async (req: Request, res: Response) => {
  const user = req.user as JwtPayload
  const data = await StreamGiveawayServices.drawNow(
    req.params.streamId,
    req.params.giveawayId,
    String(user.userId),
  )
  sendResponse(res, { statusCode: StatusCodes.OK, success: true, message: 'Winner drawn.', data })
})

const cancelGiveaway = catchAsync(async (req: Request, res: Response) => {
  const user = req.user as JwtPayload
  const data = await StreamGiveawayServices.cancelGiveaway(
    req.params.streamId,
    req.params.giveawayId,
    String(user.userId),
  )
  sendResponse(res, { statusCode: StatusCodes.OK, success: true, message: 'Giveaway cancelled.', data })
})

const getLotShipping = catchAsync(async (req: Request, res: Response) => {
  const user = req.user as JwtPayload
  const amount = await ShippingServices.estimateLotShipping(String(user.userId), req.params.productId)
  sendResponse(res, { statusCode: StatusCodes.OK, success: true, message: 'Shipping estimate.', data: { amount } })
})

const spinWheel = catchAsync(async (req: Request, res: Response) => {
  const user = req.user as JwtPayload
  const { streamId } = req.params
  const result = await AuctionServices.spinWheel(streamId, user.userId, req.body)
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Wheel spun successfully and winning prize recorded.',
    data: result,
  })
})

const getStreamSales = catchAsync(async (req: Request, res: Response) => {
  const user = req.user as JwtPayload
  const { streamId } = req.params
  const result = await AuctionServices.getStreamSales(streamId, user.userId)
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Live stream sales retrieved successfully.',
    data: result,
  })
})

const getStreamSummary = catchAsync(async (req: Request, res: Response) => {
  const user = req.user as JwtPayload
  const { streamId } = req.params
  const result = await AuctionServices.getStreamSummary(streamId, user.userId)
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Live stream post-show summary retrieved successfully.',
    data: result,
  })
})

const getStreamAdminOverview = catchAsync(async (req: Request, res: Response) => {
  const result = await AuctionServices.getStreamAdminOverview(req.params.streamId)
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Live stream overview retrieved successfully.',
    data: result,
  })
})

const getCompletedShowsForShipping = catchAsync(async (req: Request, res: Response) => {
  const user = req.user as JwtPayload
  const data = await AuctionServices.getCompletedShowsForShipping(user.userId)
  sendResponse(res, { statusCode: StatusCodes.OK, success: true, message: 'Completed shows retrieved.', data })
})

const getShowShipments = catchAsync(async (req: Request, res: Response) => {
  const user = req.user as JwtPayload
  const data = await AuctionServices.getShowShipments(req.params.streamId, user.userId)
  // Winners who still have to pay; their items ship once they do.
  const awaitingPayment = await AuctionPaymentServices.getShowUnpaidWins(req.params.streamId, user.userId)
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: 'Show shipments retrieved.',
    data: { ...data, awaitingPayment },
  })
})

// Stripe Checkout lands here after an auction win is paid (or abandoned).
// Settle the order if we can, then open My purchases in the app.
const checkoutReturn = catchAsync(async (req: Request, res: Response) => {
  const sessionId = String(req.query.session_id || '')
  if (sessionId.startsWith('cs_')) {
    await AuctionPaymentServices.settleCheckout(sessionId).catch(err =>
      console.error('[CheckoutReturn] settle failed:', err?.message),
    )
  }
  renderAppBounce(res, {
    heading: 'Payment received',
    body: 'Thank you! Taking you back to AREIS to see your order.',
    deepLink: 'culturecards://purchases?paid=1',
    button: 'Open AREIS',
  })
})

const checkoutCancel = catchAsync(async (_req: Request, res: Response) => {
  renderAppBounce(res, {
    heading: 'Payment not completed',
    body: 'No money was taken. You can pay from My purchases before the link expires.',
    deepLink: 'culturecards://purchases',
    button: 'Back to AREIS',
  })
})

const createWinIntent = catchAsync(async (req: Request, res: Response) => {
  const user = req.user as JwtPayload
  const data = await AuctionWinIntentServices.createWinIntent(
    user.userId,
    String(req.params.paymentId),
    req.body?.shippingAddress,
  )
  sendResponse(res, { statusCode: StatusCodes.OK, success: true, message: 'Payment ready.', data })
})

const confirmWinIntent = catchAsync(async (req: Request, res: Response) => {
  const user = req.user as JwtPayload
  const data = await AuctionWinIntentServices.confirmWinIntent(user.userId, String(req.params.paymentId))
  sendResponse(res, {
    statusCode: StatusCodes.OK,
    success: true,
    message: data.status === 'paid' ? 'Payment confirmed. Your order is placed.' : 'Payment is still processing.',
    data,
  })
})

// Auction wins the signed-in buyer still has to pay for.
const getMyUnpaidWins = catchAsync(async (req: Request, res: Response) => {
  const user = req.user as JwtPayload
  const data = await AuctionPaymentServices.getMyUnpaidWins(user.userId)
  sendResponse(res, { statusCode: StatusCodes.OK, success: true, message: 'Unpaid auction wins retrieved.', data })
})

export const AuctionControllers = {
  checkoutReturn,
  checkoutCancel,
  getMyUnpaidWins,
  createWinIntent,
  confirmWinIntent,
  getCompletedShowsForShipping,
  getShowShipments,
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
  startGiveaway,
  getCurrentGiveaway,
  joinGiveaway,
  drawGiveaway,
  cancelGiveaway,
  getLotShipping,
  spinWheel,
  getStreamSales,
  getStreamSummary,
  getStreamAdminOverview,
}
