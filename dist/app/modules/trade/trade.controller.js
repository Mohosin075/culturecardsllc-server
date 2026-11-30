"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.TradeControllers = void 0;
const http_status_codes_1 = require("http-status-codes");
const trade_service_1 = require("./trade.service");
const tradeFulfillment_service_1 = require("./tradeFulfillment.service");
const tradeSettlement_service_1 = require("./tradeSettlement.service");
const trade_model_1 = require("./trade.model");
const user_1 = require("../../../enum/user");
const catchAsync_1 = __importDefault(require("../../../shared/catchAsync"));
const sendResponse_1 = __importDefault(require("../../../shared/sendResponse"));
const ApiError_1 = __importDefault(require("../../../errors/ApiError"));
const createTradeOffer = (0, catchAsync_1.default)(async (req, res) => {
    const user = req.user;
    // senderId always from authenticated user — never trust client body
    const payload = { ...req.body, senderId: user.userId };
    const result = await trade_service_1.TradeServices.createTradeOffer(payload);
    (0, sendResponse_1.default)(res, {
        statusCode: http_status_codes_1.StatusCodes.CREATED,
        success: true,
        message: 'Trade proposal submitted successfully.',
        data: result,
    });
});
const getTradeOffers = (0, catchAsync_1.default)(async (req, res) => {
    const user = req.user;
    const userId = req.query.userId || user.userId;
    const type = req.query.type || 'received';
    if (!userId) {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.BAD_REQUEST, 'userId is required.');
    }
    const result = await trade_service_1.TradeServices.getTradeOffers(userId, type);
    (0, sendResponse_1.default)(res, {
        statusCode: http_status_codes_1.StatusCodes.OK,
        success: true,
        message: 'Trade offers retrieved successfully.',
        data: result,
    });
});
const acceptTradeOffer = (0, catchAsync_1.default)(async (req, res) => {
    const user = req.user;
    const result = await trade_service_1.TradeServices.acceptTradeOffer(req.params.id, user.userId, user.role);
    (0, sendResponse_1.default)(res, {
        statusCode: http_status_codes_1.StatusCodes.OK,
        success: true,
        message: 'Trade offer accepted. Both traders now pay their fee and shipping.',
        data: result,
    });
});
const declineTradeOffer = (0, catchAsync_1.default)(async (req, res) => {
    const user = req.user;
    const result = await trade_service_1.TradeServices.declineTradeOffer(req.params.id, user.userId, user.role);
    (0, sendResponse_1.default)(res, {
        statusCode: http_status_codes_1.StatusCodes.OK,
        success: true,
        message: 'Trade offer declined.',
        data: result,
    });
});
const completeTradeOffer = (0, catchAsync_1.default)(async (req, res) => {
    const user = req.user;
    const result = await trade_service_1.TradeServices.completeTradeOffer(req.params.id, user.userId);
    // Three shapes come back: a payment this user still owes, a note that the
    // other side has not paid yet, or the trade as it travels through ARIES.
    const message = (result === null || result === void 0 ? void 0 : result.clientSecret)
        ? 'Pay your trade fee and shipping to continue.'
        : (result === null || result === void 0 ? void 0 : result.awaitingCounterparty)
            ? 'Your payment is settled. Waiting for the other trader to pay.'
            : (result === null || result === void 0 ? void 0 : result.stage) === 'completed'
                ? 'Trade completed. Ownership transferred.'
                : 'Payment received. Your items now travel through ARIES for authentication.';
    (0, sendResponse_1.default)(res, {
        statusCode: http_status_codes_1.StatusCodes.OK,
        success: true,
        message,
        data: result,
    });
});
const isAdmin = (user) => (user === null || user === void 0 ? void 0 : user.role) === user_1.USER_ROLES.ADMIN || (user === null || user === void 0 ? void 0 : user.role) === user_1.USER_ROLES.SUPER_ADMIN;
const assertCanView = async (offerId, user) => {
    if (isAdmin(user))
        return;
    const offer = await trade_model_1.TradeOffer.findById(offerId).select('senderId receiverId').lean();
    if (!offer)
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.NOT_FOUND, 'Trade not found');
    if (![String(offer.senderId), String(offer.receiverId)].includes(String(user.userId))) {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.FORBIDDEN, 'You are not part of this trade.');
    }
};
const getTradeDetail = (0, catchAsync_1.default)(async (req, res) => {
    const user = req.user;
    const result = await tradeFulfillment_service_1.TradeFulfillment.getTradeForUser(req.params.id, user.userId, isAdmin(user));
    (0, sendResponse_1.default)(res, {
        statusCode: http_status_codes_1.StatusCodes.OK,
        success: true,
        message: 'Trade retrieved successfully.',
        data: result,
    });
});
const payExtraCharge = (0, catchAsync_1.default)(async (req, res) => {
    const user = req.user;
    const result = await tradeSettlement_service_1.TradeSettlementServices.createExtraChargeIntent(req.params.id, user.userId);
    (0, sendResponse_1.default)(res, {
        statusCode: http_status_codes_1.StatusCodes.OK,
        success: true,
        message: 'nothingDue' in result ? 'Nothing is due on this trade.' : 'Pay the shipping difference.',
        data: result,
    });
});
// ── Admin ───────────────────────────────────────────────────────────────────
const adminListTrades = (0, catchAsync_1.default)(async (req, res) => {
    const { stage, status, search } = req.query;
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
    const filter = {};
    if (stage)
        filter.stage = stage;
    if (status)
        filter.status = status;
    else
        filter.status = { $in: ['accepted', 'completed', 'cancelled'] };
    if (search)
        filter.tradeCode = new RegExp(`^${search.replace(/[^A-Za-z0-9-]/g, '')}`, 'i');
    const [data, total] = await Promise.all([
        trade_model_1.TradeOffer.find(filter)
            .select('-history -shipments.events')
            .sort({ updatedAt: -1 })
            .skip((page - 1) * limit)
            .limit(limit)
            .populate('senderId', 'name fullName email')
            .populate('receiverId', 'name fullName email')
            .populate('senderProductIds', 'title images estValue')
            .populate('receiverProductIds', 'title images estValue')
            .lean(),
        trade_model_1.TradeOffer.countDocuments(filter),
    ]);
    (0, sendResponse_1.default)(res, {
        statusCode: http_status_codes_1.StatusCodes.OK,
        success: true,
        message: 'Trades retrieved successfully.',
        meta: { page, limit, total, totalPage: Math.ceil(total / limit) },
        data,
    });
});
const adminAction = (run, message) => (0, catchAsync_1.default)(async (req, res) => {
    const user = req.user;
    await run(req, user);
    const result = await tradeFulfillment_service_1.TradeFulfillment.getTradeForUser(req.params.id, user.userId, true);
    (0, sendResponse_1.default)(res, { statusCode: http_status_codes_1.StatusCodes.OK, success: true, message, data: result });
});
const adminMarkReceived = adminAction((req, user) => tradeFulfillment_service_1.TradeFulfillment.markReceived(req.params.id, req.body.party, user.userId), 'Item marked as received.');
const adminAuthenticate = adminAction((req, user) => tradeFulfillment_service_1.TradeFulfillment.authenticateItem(req.params.id, req.body.party, req.body.passed, req.body.note, user.userId), 'Authentication recorded.');
const adminShipBack = adminAction((req, user) => tradeFulfillment_service_1.TradeFulfillment.shipBack(req.params.id, user.userId), 'Return labels bought.');
const adminRetryLabels = adminAction((req, user) => tradeFulfillment_service_1.TradeFulfillment.startFulfillment(req.params.id, user.userId), 'Inbound labels checked.');
const adminComplete = adminAction((req, user) => tradeFulfillment_service_1.TradeFulfillment.completeTrade(req.params.id, user.userId), 'Trade completed.');
const adminCancel = (0, catchAsync_1.default)(async (req, res) => {
    const user = req.user;
    const { faultParty, reason, dryRun } = req.body;
    const { plan } = await tradeFulfillment_service_1.TradeFulfillment.cancelTrade(req.params.id, {
        faultParty,
        reason,
        dryRun,
        actorId: user.userId,
    });
    const trade = await tradeFulfillment_service_1.TradeFulfillment.getTradeForUser(req.params.id, user.userId, true);
    (0, sendResponse_1.default)(res, {
        statusCode: http_status_codes_1.StatusCodes.OK,
        success: true,
        message: dryRun ? 'Cancellation preview.' : 'Trade cancelled and refunds issued.',
        data: { plan, trade },
    });
});
const getTradeSettlement = (0, catchAsync_1.default)(async (req, res) => {
    const user = req.user;
    await assertCanView(req.params.id, user);
    const result = await trade_service_1.TradeServices.getSettlement(req.params.id);
    (0, sendResponse_1.default)(res, {
        statusCode: http_status_codes_1.StatusCodes.OK,
        success: true,
        message: 'Trade settlement status retrieved successfully.',
        data: result,
    });
});
exports.TradeControllers = {
    createTradeOffer,
    getTradeOffers,
    acceptTradeOffer,
    declineTradeOffer,
    completeTradeOffer,
    getTradeSettlement,
    getTradeDetail,
    payExtraCharge,
    adminListTrades,
    adminMarkReceived,
    adminAuthenticate,
    adminShipBack,
    adminRetryLabels,
    adminComplete,
    adminCancel,
};
