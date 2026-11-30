"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.AuctionRoutes = void 0;
const express_1 = __importDefault(require("express"));
const auction_controller_1 = require("./auction.controller");
const validateRequest_1 = __importDefault(require("../../middleware/validateRequest"));
const auction_validation_1 = require("./auction.validation");
const auth_1 = __importDefault(require("../../middleware/auth"));
const user_1 = require("../../../enum/user");
const router = express_1.default.Router();
// Public: Stripe's browser redirect after checkout (no app token available).
router.get('/checkout/return', auction_controller_1.AuctionControllers.checkoutReturn);
router.get('/checkout/cancel', auction_controller_1.AuctionControllers.checkoutCancel);
router.get('/wins/unpaid', (0, auth_1.default)(user_1.USER_ROLES.SELLER, user_1.USER_ROLES.BUYER), auction_controller_1.AuctionControllers.getMyUnpaidWins);
// In-app (PaymentSheet) payment for a win: start, then confirm.
router.post('/wins/:paymentId/intent', (0, auth_1.default)(user_1.USER_ROLES.SELLER, user_1.USER_ROLES.BUYER), auction_controller_1.AuctionControllers.createWinIntent);
router.post('/wins/:paymentId/confirm', (0, auth_1.default)(user_1.USER_ROLES.SELLER, user_1.USER_ROLES.BUYER), auction_controller_1.AuctionControllers.confirmWinIntent);
router.get('/shipping/shows', (0, auth_1.default)(user_1.USER_ROLES.SELLER, user_1.USER_ROLES.BUYER), auction_controller_1.AuctionControllers.getCompletedShowsForShipping);
router.get('/shipping/shows/:streamId', (0, auth_1.default)(user_1.USER_ROLES.SELLER, user_1.USER_ROLES.BUYER), auction_controller_1.AuctionControllers.getShowShipments);
// GET /token — Generate Agora RTC token (authenticated users only)
router.get('/token', (0, auth_1.default)(user_1.USER_ROLES.BUYER, user_1.USER_ROLES.SELLER, user_1.USER_ROLES.ADMIN, user_1.USER_ROLES.SUPER_ADMIN), auction_controller_1.AuctionControllers.generateAgoraToken);
// POST /stream — Create live stream session (seller only)
router.post('/stream', (0, auth_1.default)(user_1.USER_ROLES.SELLER, user_1.USER_ROLES.ADMIN, user_1.USER_ROLES.SUPER_ADMIN), (0, validateRequest_1.default)(auction_validation_1.AuctionValidations.createLiveStreamSchema), auction_controller_1.AuctionControllers.createLiveStream);
// POST /stream/start-scheduled/:streamId — Start a scheduled stream (seller only)
router.post('/stream/start-scheduled/:streamId', (0, auth_1.default)(user_1.USER_ROLES.SELLER, user_1.USER_ROLES.ADMIN, user_1.USER_ROLES.SUPER_ADMIN), auction_controller_1.AuctionControllers.startScheduledStream);
// POST /stream/:streamId/bookmark — Toggle bookmark for upcoming stream (buyer/seller)
router.post('/stream/:streamId/bookmark', (0, auth_1.default)(user_1.USER_ROLES.BUYER, user_1.USER_ROLES.SELLER, user_1.USER_ROLES.ADMIN, user_1.USER_ROLES.SUPER_ADMIN), (0, validateRequest_1.default)(auction_validation_1.AuctionValidations.toggleBookmarkSchema), auction_controller_1.AuctionControllers.toggleBookmarkShow);
// GET /saved-shows — Get user's saved/bookmarked upcoming shows
router.get('/saved-shows', (0, auth_1.default)(user_1.USER_ROLES.BUYER, user_1.USER_ROLES.SELLER, user_1.USER_ROLES.ADMIN, user_1.USER_ROLES.SUPER_ADMIN), auction_controller_1.AuctionControllers.getSavedShows);
// GET /streams — List all live streams (public)
router.get('/streams', auction_controller_1.AuctionControllers.getLiveStreams);
// GET /admin/stream/:streamId/overview — Per-show inventory, giveaways, spins and tips (admin only)
router.get('/admin/stream/:streamId/overview', (0, auth_1.default)(user_1.USER_ROLES.ADMIN, user_1.USER_ROLES.SUPER_ADMIN), auction_controller_1.AuctionControllers.getStreamAdminOverview);
// PATCH /stream/:streamId/inventory — Update inventory products attached to a live stream (seller only)
router.patch('/stream/:streamId/inventory', (0, auth_1.default)(user_1.USER_ROLES.SELLER, user_1.USER_ROLES.ADMIN, user_1.USER_ROLES.SUPER_ADMIN), (0, validateRequest_1.default)(auction_validation_1.AuctionValidations.updateStreamInventorySchema), auction_controller_1.AuctionControllers.updateStreamInventory);
// GET /stream/:streamId/inventory — Get inventory products attached to a live stream (public/auth)
router.get('/stream/:streamId/inventory', auction_controller_1.AuctionControllers.getStreamInventory);
// POST /stream/:streamId/inventory/add — Add new or existing item to live stream inventory (seller only)
router.post('/stream/:streamId/inventory/add', (0, auth_1.default)(user_1.USER_ROLES.SELLER, user_1.USER_ROLES.ADMIN, user_1.USER_ROLES.SUPER_ADMIN), auction_controller_1.AuctionControllers.addStreamInventoryItem);
// POST /stream/:streamId/attach-spin-prize — Attach spin wheel prize to buyer's order (seller only)
router.post('/stream/:streamId/attach-spin-prize', (0, auth_1.default)(user_1.USER_ROLES.SELLER, user_1.USER_ROLES.ADMIN, user_1.USER_ROLES.SUPER_ADMIN), auction_controller_1.AuctionControllers.attachSpinWheelPrize);
// POST /stream/:streamId/giveaway-item — Run item as giveaway and draw winner (seller only)
router.post('/stream/:streamId/giveaway-item', (0, auth_1.default)(user_1.USER_ROLES.SELLER, user_1.USER_ROLES.ADMIN, user_1.USER_ROLES.SUPER_ADMIN), auction_controller_1.AuctionControllers.runStreamGiveawayItem);
// POST /item — Register a product as an auction item (seller only)
router.post('/item', (0, auth_1.default)(user_1.USER_ROLES.SELLER, user_1.USER_ROLES.ADMIN, user_1.USER_ROLES.SUPER_ADMIN), (0, validateRequest_1.default)(auction_validation_1.AuctionValidations.createAuctionItemSchema), auction_controller_1.AuctionControllers.createAuctionItem);
// POST /item/quick-start — 1-Click quick launch active auction from stream inventory (seller only)
router.post('/item/quick-start', (0, auth_1.default)(user_1.USER_ROLES.SELLER, user_1.USER_ROLES.ADMIN, user_1.USER_ROLES.SUPER_ADMIN), (0, validateRequest_1.default)(auction_validation_1.AuctionValidations.quickStartAuctionSchema), auction_controller_1.AuctionControllers.quickStartAuctionItem);
// POST /bid — Place a bid on an auction item (authenticated users)
router.post('/bid', (0, auth_1.default)(user_1.USER_ROLES.BUYER, user_1.USER_ROLES.SELLER), (0, validateRequest_1.default)(auction_validation_1.AuctionValidations.placeBidSchema), auction_controller_1.AuctionControllers.placeBidSecure);
// GET /stream/:streamId/items — Get auction items for a stream (authenticated users)
router.get('/stream/:streamId/items', (0, auth_1.default)(user_1.USER_ROLES.BUYER, user_1.USER_ROLES.SELLER, user_1.USER_ROLES.ADMIN, user_1.USER_ROLES.SUPER_ADMIN), auction_controller_1.AuctionControllers.getAuctionItemsByStream);
// PATCH /stream/:streamId/status — Update stream status (seller/admin)
router.patch('/stream/:streamId/status', (0, auth_1.default)(user_1.USER_ROLES.SELLER, user_1.USER_ROLES.ADMIN, user_1.USER_ROLES.SUPER_ADMIN), (0, validateRequest_1.default)(auction_validation_1.AuctionValidations.updateLiveStreamStatusSchema), auction_controller_1.AuctionControllers.updateLiveStreamStatus);
// POST /item/:id/complete — Complete auction, trigger winner payment (seller only)
router.post('/item/:id/complete', (0, auth_1.default)(user_1.USER_ROLES.SELLER, user_1.USER_ROLES.ADMIN, user_1.USER_ROLES.SUPER_ADMIN), auction_controller_1.AuctionControllers.completeAuction);
// POST /stream/:streamId/spin-wheel — Authoritative server spin wheel (seller only, max 4 items)
router.post('/stream/:streamId/spin-wheel', (0, auth_1.default)(user_1.USER_ROLES.SELLER, user_1.USER_ROLES.ADMIN, user_1.USER_ROLES.SUPER_ADMIN), auction_controller_1.AuctionControllers.spinWheel);
// GET /stream/:streamId/sales — Real-time live show sales view for host (seller only)
router.get('/stream/:streamId/sales', (0, auth_1.default)(user_1.USER_ROLES.SELLER, user_1.USER_ROLES.ADMIN, user_1.USER_ROLES.SUPER_ADMIN), auction_controller_1.AuctionControllers.getStreamSales);
// GET /stream/:streamId/summary — Post-show metrics, sold orders & shipping labels (seller only)
router.get('/stream/:streamId/summary', (0, auth_1.default)(user_1.USER_ROLES.SELLER, user_1.USER_ROLES.ADMIN, user_1.USER_ROLES.SUPER_ADMIN), auction_controller_1.AuctionControllers.getStreamSummary);
exports.AuctionRoutes = router;
exports.default = exports.AuctionRoutes;
