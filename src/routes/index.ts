import { UserRoutes } from '../app/modules/user/user.route'
import { AuthRoutes } from '../app/modules/auth/auth.route'
import express, { Router } from 'express'
import { PublicRoutes } from '../app/modules/public/public.route'
import { HomeContentRoutes } from '../app/modules/homeContent/homeContent.route'
import { SupportRoutes } from '../app/modules/support/support.route'
import { UploadRoutes } from '../app/modules/upload/upload.route'
import { PaymentRoutes } from '../app/modules/payment/payment.route'
import { NotificationRoutes } from '../app/modules/notification/notification.routes'
import { MessageRoutes } from '../app/modules/message/message.routes'
import { ChatRoutes } from '../app/modules/chat/chat.routes'
import { ReviewRoutes } from '../app/modules/review/review.route'
import { CategoryRoutes } from '../app/modules/category/category.route'
import { FavouriteRoutes } from '../app/modules/favourite/favourite.route'
import { SubscriptionRoutes } from '../app/modules/subscription/subscription.route'
import { LocationRoutes } from '../app/modules/location/location.route'
import { ProductRoutes } from '../app/modules/product/product.route'
import { AuctionRoutes } from '../app/modules/auction/auction.route'
import { TradeRoutes } from '../app/modules/trade/trade.route'
import { OrderRoutes } from '../app/modules/order/order.route'
import { DashboardRoutes } from '../app/modules/dashboard/dashboard.route'
import { FollowRoutes } from '../app/modules/follow/follow.route'
import { GiveawayRoutes } from '../app/modules/giveaway/giveaway.route'
import { PartnerRoutes } from '../app/modules/partner/partner.route'
import { TipRoutes } from '../app/modules/tip/tip.route'
import { SellerRoutes } from '../app/modules/seller/seller.route'
import { RefundRoutes } from '../app/modules/refund/refund.route'
import { ShippingRoutes } from '../app/modules/shipping/shipping.route'
import { SearchRoutes } from '../app/modules/search/search.route'
import { LiveStream } from '../app/modules/auction/auction.model'
import catchAsync from '../shared/catchAsync'
import sendResponse from '../shared/sendResponse'
import { StatusCodes } from 'http-status-codes'

const router = express.Router()

const liveStreamRouter = express.Router()
liveStreamRouter.get(
  '/user/:userId',
  catchAsync(async (req, res) => {
    const { userId } = req.params
    const status = req.query.status as string
    const query: any = { sellerId: userId }
    if (status) {
      if (status === 'upcoming') {
        query.status = { $in: ['scheduled', 'upcoming'] }
      } else {
        query.status = status
      }
    }
    const streams = await LiveStream.find(query)
      .populate('sellerId', 'name fullName email image photo profile isCelebrity')
      .sort({ scheduledStartTime: 1, createdAt: -1 })
    sendResponse(res, {
      statusCode: StatusCodes.OK,
      success: true,
      message: 'User live streams retrieved successfully',
      data: streams,
    })
  }),
)

const apiRoutes: { path: string; route: Router }[] = [
  { path: '/live-stream', route: liveStreamRouter },
  {
    path: '/auth',
    route: AuthRoutes,
  },
  {
    path: '/users',
    route: UserRoutes,
  },
  {
    path: '/subscription',
    route: SubscriptionRoutes,
  },

  { path: '/support', route: SupportRoutes },
  { path: '/notifications', route: NotificationRoutes },
  { path: '/upload', route: UploadRoutes },
  { path: '/payment', route: PaymentRoutes },
  { path: '/message', route: MessageRoutes },
  { path: '/chat', route: ChatRoutes },
  { path: '/review', route: ReviewRoutes },
  { path: '/category', route: CategoryRoutes },
  { path: '/categories', route: CategoryRoutes },
  { path: '/favourite', route: FavouriteRoutes },
  { path: '/public', route: PublicRoutes },
  { path: '/home-content', route: HomeContentRoutes },
  { path: '/locations', route: LocationRoutes },
  { path: '/products', route: ProductRoutes },
  { path: '/auctions', route: AuctionRoutes },
  { path: '/trades', route: TradeRoutes },
  { path: '/orders', route: OrderRoutes },
  { path: '/dashboard', route: DashboardRoutes },
  { path: '/follow', route: FollowRoutes },
  { path: '/giveaway', route: GiveawayRoutes },
  { path: '/partner', route: PartnerRoutes },
  { path: '/tip', route: TipRoutes },
  { path: '/seller', route: SellerRoutes },
  { path: '/refunds', route: RefundRoutes },
  { path: '/shipping', route: ShippingRoutes },
  { path: '/search', route: SearchRoutes },
]

apiRoutes.forEach(route => {
  router.use(route.path, route.route)
})

export default router
