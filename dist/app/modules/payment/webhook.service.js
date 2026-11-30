"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.WebhookService = exports.createAuctionWinOrder = void 0;
const http_status_codes_1 = require("http-status-codes");
const orderAddress_1 = require("../order/orderAddress");
const stripe_1 = __importDefault(require("../../../config/stripe"));
const ApiError_1 = __importDefault(require("../../../errors/ApiError"));
const payment_model_1 = require("./payment.model");
const emailHelper_1 = require("../../../helpers/emailHelper");
const order_model_1 = require("../order/order.model");
const auction_model_1 = require("../auction/auction.model");
const product_model_1 = require("../product/product.model");
const trade_model_1 = require("../trade/trade.model");
const chat_model_1 = require("../chat/chat.model");
const message_model_1 = require("../message/message.model");
const server_1 = require("../../../server");
const user_model_1 = require("../user/user.model");
const shippingHelper_1 = require("../../../helpers/shippingHelper");
const tradeVote_service_1 = require("../trade/tradeVote.service");
const partner_service_1 = require("../partner/partner.service");
const order_service_1 = require("../order/order.service");
/** ARIES's application fee on a Stripe payment intent, in dollars. */
const platformFeeOf = (paymentIntent) => {
    const cents = paymentIntent === null || paymentIntent === void 0 ? void 0 : paymentIntent.application_fee_amount;
    return typeof cents === 'number' ? cents / 100 : 0;
};
/**
 * Creates the order for a paid auction win and tells the seller. Shared by the
 * Stripe Checkout path and the in-app PaymentSheet path. Runs inside the
 * caller's Mongo transaction; seller alerts run after it commits.
 */
const createAuctionWinOrder = async (args) => {
    const { meta, totalPaid, paymentIntentId, stripeAccountId, platformFee, mongoSession, afterCommit, shippingOverride } = args;
    const product = await product_model_1.Product.findById(meta.productId).session(mongoSession);
    if (product) {
        const buyerUser = await user_model_1.User.findById(meta.winnerId).session(mongoSession);
        const shippingAddress = shippingOverride || (0, orderAddress_1.savedDeliveryAddress)(buyerUser);
        const auction = meta.auctionItemId
            ? await auction_model_1.AuctionItem.findById(meta.auctionItemId).select('streamId').session(mongoSession)
            : null;
        const orderPayload = {
            buyerId: meta.winnerId,
            sellerId: meta.sellerId,
            streamId: auction === null || auction === void 0 ? void 0 : auction.streamId,
            productId: meta.productId,
            purchaseType: 'auction_win',
            paymentIntentId,
            stripeAccountId,
            paymentStatus: 'paid',
            deliveryStatus: 'pending',
            shippingAddress,
            amountDetails: {
                itemSubtotal: totalPaid,
                shipping: 0,
                taxes: 0,
                processingFee: 0,
                charityContribution: 0,
                totalPaid: totalPaid,
                platformFee,
            },
        };
        await (0, shippingHelper_1.initializeOrderShipping)(orderPayload, product);
        // Create order
        const [order] = await order_model_1.Order.create([orderPayload], { session: mongoSession });
        // Tell the seller right away (in-app notification, socket, push).
        afterCommit.push(() => { var _a; return (0, order_service_1.notifySellerOfNewOrder)(order, product.title, (_a = product.images) === null || _a === void 0 ? void 0 : _a[0]); });
        // Record partner commission (50/50 split)
        partner_service_1.PartnerService.recordCommissionForOrder({
            buyerId: meta.winnerId,
            orderId: order._id.toString(),
            transactionAmount: totalPaid,
        }).catch(err => console.error('Partner commission error in webhook:', err));
        // Decrement product stock by 1; mark status as sold only when remaining stock reaches 0
        const currentStock = typeof product.stock === 'number' ? product.stock : 1;
        const newStock = Math.max(0, currentStock - 1);
        const newStatus = newStock > 0 ? 'active' : 'sold';
        await product_model_1.Product.findByIdAndUpdate(meta.productId, { status: newStatus, stock: newStock }, { session: mongoSession });
        // Chat message to seller
        const chat = await chat_model_1.Chat.findOne({
            participants: { $all: [meta.winnerId, meta.sellerId] },
        });
        if (chat) {
            await message_model_1.Message.create([
                {
                    chatId: chat._id,
                    sender: meta.winnerId,
                    text: `🏆 Auction Won! Payment complete. Order #${order._id.toString().substring(0, 8).toUpperCase()} created.`,
                    messageType: 'order_update',
                    seen: false,
                    metadata: { orderId: order._id.toString(), statusLabel: 'AUCTION WON 🏆' },
                },
            ], { session: mongoSession });
        }
        // Socket notify seller
        if (server_1.io) {
            server_1.io.to(meta.sellerId).emit('auction-payment-received', {
                orderId: order._id.toString(),
                productId: meta.productId,
                message: 'Auction payment received! Order created.',
            });
        }
    }
};
exports.createAuctionWinOrder = createAuctionWinOrder;
const handleCheckoutSessionCompleted = async (sessionData, stripeAccountId) => {
    var _a, _b, _c, _d, _e;
    try {
        console.log('🔔 Processing Checkout Session Completed:', sessionData.id);
        const sessionWithDetails = await stripe_1.default.checkout.sessions.retrieve(sessionData.id, {
            expand: ['payment_intent', 'line_items'],
        }, stripeAccountId ? { stripeAccount: stripeAccountId } : undefined);
        if (sessionWithDetails.payment_status === 'unpaid')
            return;
        let lookupId;
        if (typeof sessionWithDetails.payment_intent === 'string') {
            lookupId = sessionWithDetails.payment_intent;
        }
        else if ((_a = sessionWithDetails.payment_intent) === null || _a === void 0 ? void 0 : _a.id) {
            lookupId = sessionWithDetails.payment_intent.id;
        }
        else {
            lookupId = sessionWithDetails.id;
        }
        const mongoSession = await payment_model_1.Payment.startSession();
        mongoSession.startTransaction();
        // Work that must wait until the transaction has committed.
        const afterCommit = [];
        try {
            const payment = await payment_model_1.Payment.findOne({
                $or: [
                    { paymentIntentId: lookupId },
                    { 'metadata.checkoutSessionId': sessionWithDetails.id },
                ],
            }).session(mongoSession);
            if (!payment) {
                throw new Error(`Payment not found for session: ${sessionWithDetails.id}`);
            }
            if (payment.status === 'succeeded') {
                await mongoSession.commitTransaction();
                // An auction win already paid in the app (PaymentSheet) and then paid
                // again on the old Checkout link: give the second payment back.
                const purchase = (_b = sessionWithDetails.metadata) === null || _b === void 0 ? void 0 : _b.purchaseType;
                if (purchase === 'auction_win' &&
                    payment.paymentIntentId &&
                    payment.paymentIntentId !== lookupId &&
                    lookupId.startsWith('pi_')) {
                    await stripe_1.default.refunds
                        .create({ payment_intent: lookupId, refund_application_fee: true }, stripeAccountId ? { stripeAccount: stripeAccountId } : undefined)
                        .then(() => console.log(`[AuctionWin] Refunded duplicate checkout payment ${lookupId}`))
                        .catch(err => console.error(`[AuctionWin] Duplicate refund failed for ${lookupId}:`, err === null || err === void 0 ? void 0 : err.message));
                }
                return;
            }
            payment.status = 'succeeded';
            payment.paymentIntentId = lookupId;
            payment.metadata = { ...payment.metadata, ...sessionWithDetails };
            await payment.save({ session: mongoSession });
            const meta = (sessionWithDetails.metadata || {});
            const purchaseType = meta.purchaseType;
            // ─── BUY NOW: update order paymentStatus + product status ───────────────────
            if (purchaseType === 'buy_now' && meta.orderId) {
                const paidOrder = await order_model_1.Order.findByIdAndUpdate(meta.orderId, { paymentStatus: 'paid' }, { session: mongoSession, new: true });
                if (meta.productId) {
                    await product_model_1.Product.findByIdAndUpdate(meta.productId, { status: 'sold' }, { session: mongoSession });
                }
                if (paidOrder) {
                    const paidOrderAny = paidOrder;
                    const totalPaid = (sessionWithDetails.amount_total || 0) / 100 || ((_c = paidOrderAny.amountDetails) === null || _c === void 0 ? void 0 : _c.totalPaid) || 0;
                    partner_service_1.PartnerService.recordCommissionForOrder({
                        buyerId: (_d = paidOrderAny.buyerId) === null || _d === void 0 ? void 0 : _d.toString(),
                        orderId: (_e = paidOrderAny._id) === null || _e === void 0 ? void 0 : _e.toString(),
                        transactionAmount: totalPaid,
                    }).catch(err => console.error('Partner commission error for buy_now:', err));
                }
            }
            // ─── AUCTION WIN: create order + mark product sold ─────────────────────────
            if (purchaseType === 'auction_win' && meta.productId && meta.winnerId && meta.sellerId) {
                await (0, exports.createAuctionWinOrder)({
                    meta,
                    totalPaid: (sessionWithDetails.amount_total || 0) / 100,
                    paymentIntentId: lookupId,
                    stripeAccountId,
                    platformFee: platformFeeOf(sessionWithDetails.payment_intent),
                    mongoSession,
                    afterCommit,
                });
            }
            // ─── TRADE SUPPLEMENT: complete trade ownership swap ─────────────────────
            if (purchaseType === 'trade_supplement' && meta.tradeOfferId) {
                const tradeOffer = await trade_model_1.TradeOffer.findById(meta.tradeOfferId).session(mongoSession);
                if (tradeOffer && tradeOffer.status === 'accepted') {
                    // Swap ownership
                    await product_model_1.Product.findByIdAndUpdate(meta.senderProductId, { sellerId: meta.receiverId, status: 'active' }, { session: mongoSession });
                    await product_model_1.Product.findByIdAndUpdate(meta.receiverProductId, { sellerId: meta.senderId, status: 'active' }, { session: mongoSession });
                    tradeOffer.status = 'completed';
                    tradeOffer.escrowStatus = 'released';
                    await tradeOffer.save({ session: mongoSession });
                    // Chat message
                    const chat = await chat_model_1.Chat.findOne({
                        participants: { $all: [meta.senderId, meta.receiverId] },
                    });
                    if (chat) {
                        await message_model_1.Message.create([
                            {
                                chatId: chat._id,
                                sender: meta.senderId,
                                text: 'Trade completed! Payment received and items exchanged. ✅',
                                messageType: 'trade_proposal',
                                seen: false,
                                metadata: { tradeOfferId: meta.tradeOfferId, statusLabel: 'TRADE COMPLETED ✅' },
                            },
                        ], { session: mongoSession });
                    }
                    // Notify both parties
                    if (server_1.io) {
                        [meta.senderId, meta.receiverId].forEach(uid => {
                            server_1.io.to(uid).emit('trade-completed', {
                                tradeOfferId: meta.tradeOfferId,
                                message: 'Trade completed! Ownership transferred. ✅',
                            });
                        });
                    }
                    // Create Community Trade Vote entry (non-blocking)
                    tradeVote_service_1.TradeVoteServices.createTradeVoteFromCompletedTrade(tradeOffer).catch(err => console.error('Failed to auto-create trade vote on supplement:', err));
                }
            }
            // ─── PRODUCT BOOST: update product isFeatured + boostedUntil ───────────────
            if (purchaseType === 'product_boost' && meta.productId) {
                const durationDays = Number(meta.boostDurationDays || '7');
                const boostedUntil = new Date();
                boostedUntil.setDate(boostedUntil.getDate() + durationDays);
                await product_model_1.Product.findByIdAndUpdate(meta.productId, { isFeatured: true, boostedUntil }, { session: mongoSession });
            }
            await mongoSession.commitTransaction();
            console.log(`✅ Payment processed: ${sessionWithDetails.id} [${purchaseType || 'unknown'}]`);
            for (const job of afterCommit) {
                await job().catch(err => console.error('Post-payment notify failed:', err));
            }
            // Send confirmation email
            await emailHelper_1.emailHelper.sendEmail({
                to: payment.userEmail,
                subject: 'Payment Successful ✅',
                html: `<p>Your payment was processed successfully. Thank you for using CultureCards!</p>`,
            });
        }
        catch (error) {
            await mongoSession.abortTransaction();
            throw error;
        }
        finally {
            mongoSession.endSession();
        }
    }
    catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.INTERNAL_SERVER_ERROR, `Checkout processing failed: ${errorMessage}`);
    }
};
const handleCheckoutSessionExpired = async (session) => {
    var _a, _b;
    const mongoSession = await payment_model_1.Payment.startSession();
    mongoSession.startTransaction();
    try {
        const payment = await payment_model_1.Payment.findOne({
            $or: [
                { paymentIntentId: session.id },
                { 'metadata.checkoutSessionId': session.id },
            ],
        }).session(mongoSession);
        // A win paid another way (in-app PaymentSheet) is not undone when its
        // unused Checkout link expires.
        if (payment && payment.status !== 'succeeded') {
            payment.status = 'failed';
            payment.metadata = { ...payment.metadata, ...session, expired: true };
            await payment.save({ session: mongoSession });
            const metadata = (payment.metadata || {});
            const purchaseType = metadata.purchaseType || ((_a = session.metadata) === null || _a === void 0 ? void 0 : _a.purchaseType);
            const productId = metadata.productId || ((_b = session.metadata) === null || _b === void 0 ? void 0 : _b.productId);
            if (purchaseType === 'auction_win' && productId) {
                await product_model_1.Product.findByIdAndUpdate(productId, { status: 'active' }, { session: mongoSession });
                console.log(`[Webhook-Expiry] Reverted product ${productId} status to active (Auction Win expired)`);
            }
        }
        await mongoSession.commitTransaction();
    }
    catch (error) {
        await mongoSession.abortTransaction();
        throw error;
    }
    finally {
        mongoSession.endSession();
    }
};
const handlePaymentSuccess = async (paymentIntent) => {
    const mongoSession = await payment_model_1.Payment.startSession();
    mongoSession.startTransaction();
    try {
        // STRICT LOOKUP: First try paymentIntentId
        let payment = await payment_model_1.Payment.findOne({
            paymentIntentId: paymentIntent.id,
        }).session(mongoSession);
        // FALLBACK LOOKUP: Use bookingId from metadata
        if (!payment) {
            const metadata = paymentIntent.metadata || {};
            const bookingId = metadata.bookingId;
            if (bookingId) {
                payment = await payment_model_1.Payment.findOne({
                    bookingId,
                    status: 'pending',
                })
                    .sort({ createdAt: -1 })
                    .session(mongoSession);
                if (payment) {
                    payment.paymentIntentId = paymentIntent.id;
                }
                else {
                    console.log(`⚠️ No record found for bookingId: ${bookingId} with status: pending`);
                }
            }
            else {
                console.log('❌ No bookingId found in metadata. Cannot perform fallback lookup.');
            }
        }
        if (!payment) {
            await mongoSession.commitTransaction();
            return;
        }
        // Check if already processed
        if (payment.status === 'succeeded') {
            await mongoSession.commitTransaction();
            return;
        }
        // Update payment
        payment.status = 'succeeded';
        // Ensure we don't overwrite crucial metadata if it exists
        payment.metadata = { ...payment.metadata, ...paymentIntent };
        await payment.save({ session: mongoSession });
        // Booking and Wallet logic removed as requested
        await mongoSession.commitTransaction();
        console.log(`Successfully processed payment intent: ${paymentIntent.id}`);
        // Send email
        if (payment.userEmail) {
            await emailHelper_1.emailHelper.sendEmail({
                to: payment.userEmail,
                subject: 'Payment Successful',
                html: `<p>Your payment was successful.</p>`,
            });
        }
    }
    catch (error) {
        await mongoSession.abortTransaction();
        throw error;
    }
    finally {
        mongoSession.endSession();
    }
};
const handlePaymentFailure = async (paymentIntent) => {
    const mongoSession = await payment_model_1.Payment.startSession();
    mongoSession.startTransaction();
    try {
        let payment = await payment_model_1.Payment.findOne({
            paymentIntentId: paymentIntent.id,
        }).session(mongoSession);
        // Fallback for failure too
        if (!payment &&
            paymentIntent.metadata &&
            paymentIntent.metadata.bookingId) {
            payment = await payment_model_1.Payment.findOne({
                bookingId: paymentIntent.metadata.bookingId,
            }).session(mongoSession);
        }
        if (payment) {
            payment.status = 'failed';
            payment.metadata = { ...payment.metadata, ...paymentIntent };
            await payment.save({ session: mongoSession });
        }
        await mongoSession.commitTransaction();
    }
    catch (error) {
        await mongoSession.abortTransaction();
        throw error;
    }
    finally {
        mongoSession.endSession();
    }
};
exports.WebhookService = {
    // Also used to settle a checkout we look up directly (when a webhook was
    // missed, or locally where Stripe can't reach the server).
    handleCheckoutSessionCompleted,
    handleCheckoutSessionExpired,
    handleWebhook: async (payload) => {
        try {
            const event = JSON.parse(payload.body.toString());
            console.log(`Processing webhook: ${event.type}`);
            switch (event.type) {
                case 'checkout.session.completed':
                    await handleCheckoutSessionCompleted(event.data.object, event.account);
                    break;
                case 'checkout.session.expired':
                    await handleCheckoutSessionExpired(event.data.object);
                    break;
                case 'payment_intent.succeeded':
                    await handlePaymentSuccess(event.data.object);
                    break;
                case 'payment_intent.payment_failed':
                    await handlePaymentFailure(event.data.object);
                    break;
                default:
                    console.log(`Unhandled event type: ${event.type}`);
            }
        }
        catch (error) {
            const errorMessage = error instanceof Error ? error.message : 'Unknown error';
            console.error('Webhook processing error:', errorMessage);
            throw new ApiError_1.default(http_status_codes_1.StatusCodes.INTERNAL_SERVER_ERROR, `Webhook processing failed: ${errorMessage}`);
        }
    },
};
