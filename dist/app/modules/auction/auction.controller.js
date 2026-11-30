"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.AuctionControllers = void 0;
const http_status_codes_1 = require("http-status-codes");
const auction_service_1 = require("./auction.service");
const auctionPayment_service_1 = require("./auctionPayment.service");
const auctionWinIntent_service_1 = require("./auctionWinIntent.service");
const appBounce_1 = require("../../../helpers/appBounce");
const catchAsync_1 = __importDefault(require("../../../shared/catchAsync"));
const sendResponse_1 = __importDefault(require("../../../shared/sendResponse"));
const ApiError_1 = __importDefault(require("../../../errors/ApiError"));
const server_1 = require("../../../server");
const jwtHelper_1 = require("../../../helpers/jwtHelper");
const config_1 = __importDefault(require("../../../config"));
const generateAgoraToken = (0, catchAsync_1.default)(async (req, res) => {
    const channelName = req.query.channelName;
    const uid = req.query.uid ? Number(req.query.uid) : 0;
    const role = req.query.role || 'subscriber';
    if (!channelName) {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.BAD_REQUEST, 'channelName is required as query parameter.');
    }
    const user = req.user;
    const result = await auction_service_1.AuctionServices.generateAgoraToken(channelName, uid, role, user === null || user === void 0 ? void 0 : user.userId);
    (0, sendResponse_1.default)(res, {
        statusCode: http_status_codes_1.StatusCodes.OK,
        success: true,
        message: 'Agora token generated successfully.',
        data: result,
    });
});
const createLiveStream = (0, catchAsync_1.default)(async (req, res) => {
    const user = req.user;
    // sellerId always comes from authenticated user, never from body
    const payload = { ...req.body, sellerId: user.userId };
    const result = await auction_service_1.AuctionServices.createLiveStream(payload);
    (0, sendResponse_1.default)(res, {
        statusCode: http_status_codes_1.StatusCodes.CREATED,
        success: true,
        message: 'Live stream session initialized successfully.',
        data: result,
    });
});
const getLiveStreams = (0, catchAsync_1.default)(async (req, res) => {
    const status = req.query.status;
    const isCelebrity = req.query.isCelebrity === 'true'
        ? true
        : req.query.isCelebrity === 'false'
            ? false
            : undefined;
    let userId;
    const tokenWithBearer = req.headers.authorization;
    if (tokenWithBearer && tokenWithBearer.startsWith('Bearer')) {
        const token = tokenWithBearer.split(' ')[1];
        try {
            const decoded = jwtHelper_1.jwtHelper.verifyToken(token, config_1.default.jwt.jwt_secret);
            userId = decoded.userId || decoded.authId;
        }
        catch (e) {
            // Ignore token verification errors since this endpoint is public
        }
    }
    const result = await auction_service_1.AuctionServices.getLiveStreams(status, userId, isCelebrity);
    (0, sendResponse_1.default)(res, {
        statusCode: http_status_codes_1.StatusCodes.OK,
        success: true,
        message: 'Live streams fetched successfully.',
        data: result,
    });
});
const createAuctionItem = (0, catchAsync_1.default)(async (req, res) => {
    const user = req.user;
    // sellerId always comes from authenticated user — use quickStartAuctionItem for ownership validation
    const result = await auction_service_1.AuctionServices.quickStartAuctionItem({
        streamId: req.body.streamId,
        productId: req.body.productId,
        startingBid: req.body.startingBid,
        timerDuration: req.body.timerDuration,
        bidIncrement: req.body.bidIncrement,
    }, user.userId);
    // Broadcast to all viewers in the stream room so they get the auctionItemId instantly
    if (server_1.io && result.streamId) {
        server_1.io.to(`stream:${result.streamId.toString()}`).emit('auction-item-started', {
            auctionItemId: result._id,
            streamId: result.streamId,
            currentBid: result.currentBid,
            bidIncrement: result.bidIncrement,
            endsAt: result.endsAt,
            product: result.productId,
        });
    }
    (0, sendResponse_1.default)(res, {
        statusCode: http_status_codes_1.StatusCodes.CREATED,
        success: true,
        message: 'Auction item registered successfully.',
        data: result,
    });
});
const getAuctionItemsByStream = (0, catchAsync_1.default)(async (req, res) => {
    const { streamId } = req.params;
    const result = await auction_service_1.AuctionServices.getAuctionItemsByStream(streamId);
    (0, sendResponse_1.default)(res, {
        statusCode: http_status_codes_1.StatusCodes.OK,
        success: true,
        message: 'Auction items fetched successfully.',
        data: result,
    });
});
const placeBidSecure = (0, catchAsync_1.default)(async (req, res) => {
    const user = req.user;
    const { auctionItemId, bidAmount } = req.body;
    // bidderId always from authenticated user
    const result = await auction_service_1.AuctionServices.placeBidSecure(auctionItemId, user.userId, bidAmount);
    (0, sendResponse_1.default)(res, {
        statusCode: http_status_codes_1.StatusCodes.OK,
        success: true,
        message: 'Bid placed successfully.',
        data: result,
    });
});
const updateLiveStreamStatus = (0, catchAsync_1.default)(async (req, res) => {
    const { streamId } = req.params;
    const { status } = req.body;
    const user = req.user;
    const result = await auction_service_1.AuctionServices.updateLiveStreamStatus(streamId, user.userId, user.role, status);
    (0, sendResponse_1.default)(res, {
        statusCode: http_status_codes_1.StatusCodes.OK,
        success: true,
        message: 'Live stream status updated successfully.',
        data: result,
    });
});
const startScheduledStream = (0, catchAsync_1.default)(async (req, res) => {
    const { streamId } = req.params;
    const user = req.user;
    const result = await auction_service_1.AuctionServices.startScheduledStream(streamId, user.userId);
    (0, sendResponse_1.default)(res, {
        statusCode: http_status_codes_1.StatusCodes.OK,
        success: true,
        message: 'Scheduled show started successfully.',
        data: result,
    });
});
const toggleBookmarkShow = (0, catchAsync_1.default)(async (req, res) => {
    const { streamId } = req.params;
    const user = req.user;
    const result = await auction_service_1.AuctionServices.toggleBookmarkShow(user.userId, streamId);
    (0, sendResponse_1.default)(res, {
        statusCode: http_status_codes_1.StatusCodes.OK,
        success: true,
        message: result.isBookmarked
            ? 'Show bookmarked successfully.'
            : 'Show bookmark removed.',
        data: result,
    });
});
const getSavedShows = (0, catchAsync_1.default)(async (req, res) => {
    const user = req.user;
    const result = await auction_service_1.AuctionServices.getSavedShows(user.userId);
    (0, sendResponse_1.default)(res, {
        statusCode: http_status_codes_1.StatusCodes.OK,
        success: true,
        message: 'Saved shows retrieved successfully.',
        data: result,
    });
});
const updateStreamInventory = (0, catchAsync_1.default)(async (req, res) => {
    const { streamId } = req.params;
    const { inventoryIds } = req.body;
    const user = req.user;
    const result = await auction_service_1.AuctionServices.updateStreamInventory(streamId, user.userId, inventoryIds);
    (0, sendResponse_1.default)(res, {
        statusCode: http_status_codes_1.StatusCodes.OK,
        success: true,
        message: 'Stream inventory updated successfully.',
        data: result,
    });
});
const getStreamInventory = (0, catchAsync_1.default)(async (req, res) => {
    const { streamId } = req.params;
    const result = await auction_service_1.AuctionServices.getStreamInventory(streamId);
    (0, sendResponse_1.default)(res, {
        statusCode: http_status_codes_1.StatusCodes.OK,
        success: true,
        message: 'Stream inventory products retrieved successfully.',
        data: result,
    });
});
const quickStartAuctionItem = (0, catchAsync_1.default)(async (req, res) => {
    const user = req.user;
    const result = await auction_service_1.AuctionServices.quickStartAuctionItem(req.body, user.userId);
    (0, sendResponse_1.default)(res, {
        statusCode: http_status_codes_1.StatusCodes.CREATED,
        success: true,
        message: 'Active auction launched successfully.',
        data: result,
    });
});
const completeAuction = (0, catchAsync_1.default)(async (req, res) => {
    const user = req.user;
    const { id } = req.params;
    const result = await auction_service_1.AuctionServices.completeAuction(id, user.userId);
    (0, sendResponse_1.default)(res, {
        statusCode: http_status_codes_1.StatusCodes.OK,
        success: true,
        message: 'Auction completed. Winner has been notified for payment.',
        data: result,
    });
});
const addStreamInventoryItem = (0, catchAsync_1.default)(async (req, res) => {
    const user = req.user;
    const { streamId } = req.params;
    const result = await auction_service_1.AuctionServices.addStreamInventoryItem(streamId, user.userId, req.body);
    (0, sendResponse_1.default)(res, {
        statusCode: http_status_codes_1.StatusCodes.CREATED,
        success: true,
        message: 'Item added to live stream inventory successfully.',
        data: result,
    });
});
const attachSpinWheelPrize = (0, catchAsync_1.default)(async (req, res) => {
    const user = req.user;
    const { streamId } = req.params;
    const result = await auction_service_1.AuctionServices.attachSpinWheelPrize(streamId, user.userId, req.body);
    (0, sendResponse_1.default)(res, {
        statusCode: http_status_codes_1.StatusCodes.OK,
        success: true,
        message: 'Spin wheel prize attached to order successfully.',
        data: result,
    });
});
const runStreamGiveawayItem = (0, catchAsync_1.default)(async (req, res) => {
    const user = req.user;
    const { streamId } = req.params;
    const result = await auction_service_1.AuctionServices.runStreamGiveawayItem(streamId, user.userId, req.body);
    (0, sendResponse_1.default)(res, {
        statusCode: http_status_codes_1.StatusCodes.OK,
        success: true,
        message: 'Stream giveaway item drawn successfully.',
        data: result,
    });
});
const spinWheel = (0, catchAsync_1.default)(async (req, res) => {
    const user = req.user;
    const { streamId } = req.params;
    const result = await auction_service_1.AuctionServices.spinWheel(streamId, user.userId, req.body);
    (0, sendResponse_1.default)(res, {
        statusCode: http_status_codes_1.StatusCodes.OK,
        success: true,
        message: 'Wheel spun successfully and winning prize recorded.',
        data: result,
    });
});
const getStreamSales = (0, catchAsync_1.default)(async (req, res) => {
    const user = req.user;
    const { streamId } = req.params;
    const result = await auction_service_1.AuctionServices.getStreamSales(streamId, user.userId);
    (0, sendResponse_1.default)(res, {
        statusCode: http_status_codes_1.StatusCodes.OK,
        success: true,
        message: 'Live stream sales retrieved successfully.',
        data: result,
    });
});
const getStreamSummary = (0, catchAsync_1.default)(async (req, res) => {
    const user = req.user;
    const { streamId } = req.params;
    const result = await auction_service_1.AuctionServices.getStreamSummary(streamId, user.userId);
    (0, sendResponse_1.default)(res, {
        statusCode: http_status_codes_1.StatusCodes.OK,
        success: true,
        message: 'Live stream post-show summary retrieved successfully.',
        data: result,
    });
});
const getStreamAdminOverview = (0, catchAsync_1.default)(async (req, res) => {
    const result = await auction_service_1.AuctionServices.getStreamAdminOverview(req.params.streamId);
    (0, sendResponse_1.default)(res, {
        statusCode: http_status_codes_1.StatusCodes.OK,
        success: true,
        message: 'Live stream overview retrieved successfully.',
        data: result,
    });
});
const getCompletedShowsForShipping = (0, catchAsync_1.default)(async (req, res) => {
    const user = req.user;
    const data = await auction_service_1.AuctionServices.getCompletedShowsForShipping(user.userId);
    (0, sendResponse_1.default)(res, { statusCode: http_status_codes_1.StatusCodes.OK, success: true, message: 'Completed shows retrieved.', data });
});
const getShowShipments = (0, catchAsync_1.default)(async (req, res) => {
    const user = req.user;
    const data = await auction_service_1.AuctionServices.getShowShipments(req.params.streamId, user.userId);
    // Winners who still have to pay; their items ship once they do.
    const awaitingPayment = await auctionPayment_service_1.AuctionPaymentServices.getShowUnpaidWins(req.params.streamId, user.userId);
    (0, sendResponse_1.default)(res, {
        statusCode: http_status_codes_1.StatusCodes.OK,
        success: true,
        message: 'Show shipments retrieved.',
        data: { ...data, awaitingPayment },
    });
});
// Stripe Checkout lands here after an auction win is paid (or abandoned).
// Settle the order if we can, then open My purchases in the app.
const checkoutReturn = (0, catchAsync_1.default)(async (req, res) => {
    const sessionId = String(req.query.session_id || '');
    if (sessionId.startsWith('cs_')) {
        await auctionPayment_service_1.AuctionPaymentServices.settleCheckout(sessionId).catch(err => console.error('[CheckoutReturn] settle failed:', err === null || err === void 0 ? void 0 : err.message));
    }
    (0, appBounce_1.renderAppBounce)(res, {
        heading: 'Payment received',
        body: 'Thank you! Taking you back to ARIES to see your order.',
        deepLink: 'culturecards://purchases?paid=1',
        button: 'Open ARIES',
    });
});
const checkoutCancel = (0, catchAsync_1.default)(async (_req, res) => {
    (0, appBounce_1.renderAppBounce)(res, {
        heading: 'Payment not completed',
        body: 'No money was taken. You can pay from My purchases before the link expires.',
        deepLink: 'culturecards://purchases',
        button: 'Back to ARIES',
    });
});
const createWinIntent = (0, catchAsync_1.default)(async (req, res) => {
    var _a;
    const user = req.user;
    const data = await auctionWinIntent_service_1.AuctionWinIntentServices.createWinIntent(user.userId, String(req.params.paymentId), (_a = req.body) === null || _a === void 0 ? void 0 : _a.shippingAddress);
    (0, sendResponse_1.default)(res, { statusCode: http_status_codes_1.StatusCodes.OK, success: true, message: 'Payment ready.', data });
});
const confirmWinIntent = (0, catchAsync_1.default)(async (req, res) => {
    const user = req.user;
    const data = await auctionWinIntent_service_1.AuctionWinIntentServices.confirmWinIntent(user.userId, String(req.params.paymentId));
    (0, sendResponse_1.default)(res, {
        statusCode: http_status_codes_1.StatusCodes.OK,
        success: true,
        message: data.status === 'paid' ? 'Payment confirmed. Your order is placed.' : 'Payment is still processing.',
        data,
    });
});
// Auction wins the signed-in buyer still has to pay for.
const getMyUnpaidWins = (0, catchAsync_1.default)(async (req, res) => {
    const user = req.user;
    const data = await auctionPayment_service_1.AuctionPaymentServices.getMyUnpaidWins(user.userId);
    (0, sendResponse_1.default)(res, { statusCode: http_status_codes_1.StatusCodes.OK, success: true, message: 'Unpaid auction wins retrieved.', data });
});
exports.AuctionControllers = {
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
    spinWheel,
    getStreamSales,
    getStreamSummary,
    getStreamAdminOverview,
};
