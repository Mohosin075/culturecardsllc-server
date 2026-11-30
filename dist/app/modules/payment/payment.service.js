"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.PaymentServices = void 0;
const user_1 = require("../../../enum/user");
const http_status_codes_1 = require("http-status-codes");
const ApiError_1 = __importDefault(require("../../../errors/ApiError"));
const payment_model_1 = require("./payment.model");
const paginationHelper_1 = require("../../../helpers/paginationHelper");
const payment_constants_1 = require("./payment.constants");
const mongoose_1 = require("mongoose");
const user_model_1 = require("../user/user.model");
const stripe_1 = __importDefault(require("../../../config/stripe"));
const product_model_1 = require("../product/product.model");
const marketplaceCharge_1 = require("./marketplaceCharge");
const webhook_service_1 = require("./webhook.service");
const emailHelper_1 = require("../../../helpers/emailHelper");
const invoiceHelper_1 = require("../../../helpers/invoiceHelper");
/** The stored customer belongs to other Stripe keys, or was deleted. */
const isMissingCustomer = (err) => (err === null || err === void 0 ? void 0 : err.code) === 'resource_missing' ||
    /no such customer/i.test((err === null || err === void 0 ? void 0 : err.message) || '');
const getOrCreateStripeCustomer = async (userData) => {
    let customerId = userData.stripeCustomerId;
    if (customerId) {
        try {
            const existing = await stripe_1.default.customers.retrieve(customerId);
            if (existing === null || existing === void 0 ? void 0 : existing.deleted)
                customerId = undefined;
        }
        catch (err) {
            if (isMissingCustomer(err)) {
                customerId = undefined;
            }
            else {
                throw err;
            }
        }
    }
    if (!customerId) {
        const customer = await stripe_1.default.customers.create({
            email: userData.email,
            name: userData.fullName || userData.name || '',
            metadata: { userId: userData._id.toString() },
        });
        customerId = customer.id;
        userData.stripeCustomerId = customerId;
        await userData.save();
    }
    return customerId;
};
const createCheckoutSession = async (user, payload) => {
    var _a, _b, _c;
    try {
        const userData = await user_model_1.User.findById(user.userId);
        if (!userData) {
            throw new ApiError_1.default(http_status_codes_1.StatusCodes.NOT_FOUND, 'User not found');
        }
        // ── Marketplace sale → direct charge on the seller's account ──────────
        //
        // The seller is resolved from the product, never taken from the request,
        // and the item price comes from the product record so the marketplace fee
        // cannot be dialled down by the client.
        const productId = (_a = payload.metadata) === null || _a === void 0 ? void 0 : _a.productId;
        if (productId && mongoose_1.Types.ObjectId.isValid(String(productId))) {
            const product = await product_model_1.Product.findById(productId).select('sellerId buyNowPrice estValue title isTradeOnly status stock');
            // Refuse before charging: a payment for an item that is gone would go
            // through and only then fail to become an order.
            if (product && (product.status !== 'active' || Number((_b = product.stock) !== null && _b !== void 0 ? _b : 1) <= 0)) {
                throw new ApiError_1.default(http_status_codes_1.StatusCodes.CONFLICT, 'Sorry, this item is no longer available.');
            }
            if (product && String(product.sellerId) === String(user.userId)) {
                throw new ApiError_1.default(http_status_codes_1.StatusCodes.BAD_REQUEST, 'You cannot buy your own item.');
            }
            if (product === null || product === void 0 ? void 0 : product.isTradeOnly) {
                throw new ApiError_1.default(http_status_codes_1.StatusCodes.BAD_REQUEST, 'This item is listed for trade only and cannot be bought.');
            }
            // Product purchases must settle on the seller's connected account.
            const payableAccount = await marketplaceCharge_1.MarketplaceCharge.findPayableConnectedAccount((_c = product === null || product === void 0 ? void 0 : product.sellerId) === null || _c === void 0 ? void 0 : _c.toString());
            if (!(product === null || product === void 0 ? void 0 : product.sellerId) || !payableAccount) {
                throw new ApiError_1.default(http_status_codes_1.StatusCodes.CONFLICT, 'This item is unavailable for purchase until the seller enables Stripe payments and payouts.');
            }
            const itemSubtotal = Number(product.buyNowPrice || product.estValue || 0);
            const totalAmount = Number(payload.amount || 0);
            if (totalAmount + 0.005 < itemSubtotal) {
                throw new ApiError_1.default(http_status_codes_1.StatusCodes.BAD_REQUEST, 'Payment amount is lower than the item price.');
            }
            const charge = await marketplaceCharge_1.MarketplaceCharge.createDirectChargeIntent({
                buyerId: user.userId.toString(),
                sellerId: product.sellerId.toString(),
                totalAmount,
                itemSubtotal,
                currency: payload.currency || 'usd',
                metadata: {
                    productId: String(productId),
                    ...(payload.orderId && { orderId: payload.orderId.toString() }),
                    ...payload.metadata,
                },
            });
            await payment_model_1.Payment.create({
                userId: user.userId,
                orderId: payload.orderId,
                userEmail: userData.email,
                amount: totalAmount,
                currency: payload.currency || 'usd',
                paymentMethod: 'stripe',
                paymentIntentId: charge.paymentIntentId,
                status: 'pending',
                metadata: {
                    productId: String(productId),
                    sellerId: product.sellerId.toString(),
                    stripeAccountId: charge.stripeAccountId,
                    platformFeeCents: charge.applicationFeeAmount,
                    ...payload.metadata,
                },
            });
            return {
                clientSecret: charge.clientSecret,
                ephemeralKey: charge.ephemeralKey,
                customer: charge.customer,
                paymentIntentId: charge.paymentIntentId,
                stripeAccountId: charge.stripeAccountId,
                platformFee: charge.applicationFeeAmount / 100,
            };
        }
        // ── Everything else (tips, trade fees, subscriptions) stays on the
        //    platform account: there is no seller to pay out.
        const customerId = await getOrCreateStripeCustomer(userData);
        const ephemeralKey = await stripe_1.default.ephemeralKeys.create({ customer: customerId }, { apiVersion: '2023-10-16' });
        const paymentIntent = await stripe_1.default.paymentIntents.create({
            amount: Math.round(payload.amount * 100),
            currency: payload.currency || 'usd',
            customer: customerId,
            metadata: {
                userId: user.userId.toString(),
                ...(payload.bookingId && { bookingId: payload.bookingId.toString() }),
                ...(payload.orderId && { orderId: payload.orderId.toString() }),
                ...(payload.tradeOfferId && { tradeOfferId: payload.tradeOfferId.toString() }),
                ...payload.metadata,
            },
        });
        await payment_model_1.Payment.create({
            userId: user.userId,
            bookingId: payload.bookingId,
            orderId: payload.orderId,
            tradeOfferId: payload.tradeOfferId,
            // The JWT carries no email; use the user record loaded above.
            userEmail: userData.email,
            amount: payload.amount,
            currency: payload.currency || 'usd',
            paymentMethod: 'stripe',
            paymentIntentId: paymentIntent.id,
            status: 'pending',
            metadata: {
                ...(payload.bookingId && { bookingId: payload.bookingId.toString() }),
                ...(payload.orderId && { orderId: payload.orderId.toString() }),
                ...(payload.tradeOfferId && { tradeOfferId: payload.tradeOfferId.toString() }),
                ...payload.metadata,
            },
        });
        return {
            clientSecret: paymentIntent.client_secret,
            ephemeralKey: ephemeralKey.secret,
            customer: customerId,
            paymentIntentId: paymentIntent.id,
        };
    }
    catch (error) {
        // Deliberate refusals (trade-only item, price too low, ...) keep their
        // own status and message; only unexpected failures become a 500.
        if (error instanceof ApiError_1.default)
            throw error;
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.INTERNAL_SERVER_ERROR, `Checkout session creation failed: ${errorMessage}`);
    }
};
const verifyCheckoutSession = async (sessionId) => {
    var _a;
    try {
        let paymentStatus = '';
        let paymentIntentId = '';
        let metadata = {};
        let fullStripeObject = null;
        if (sessionId.startsWith('pi_')) {
            const intent = await stripe_1.default.paymentIntents.retrieve(sessionId);
            paymentStatus = intent.status === 'succeeded' ? 'paid' : intent.status;
            paymentIntentId = intent.id;
            metadata = intent.metadata;
            fullStripeObject = intent;
            console.log('🔍 Verifying Payment Intent:', intent.id);
        }
        else {
            const session = await stripe_1.default.checkout.sessions.retrieve(sessionId, {
                expand: ['payment_intent'],
            });
            paymentStatus = session.payment_status;
            paymentIntentId = (typeof session.payment_intent === 'string' ? session.payment_intent : (_a = session.payment_intent) === null || _a === void 0 ? void 0 : _a.id) || '';
            metadata = session.metadata;
            fullStripeObject = session;
            console.log('🔍 Verifying Checkout Session:', session.id);
        }
        // Find payment record using either paymentIntentId (legacy/direct) or metadata.checkoutSessionId (correct for checkout)
        const payment = await payment_model_1.Payment.findOne({
            $or: [
                { paymentIntentId: sessionId },
                { 'metadata.checkoutSessionId': sessionId },
                { paymentIntentId: paymentIntentId },
            ],
        }).populate('userId', 'name email');
        if (!payment) {
            throw new ApiError_1.default(http_status_codes_1.StatusCodes.NOT_FOUND, 'Payment not found');
        }
        // Update payment status based on session or intent
        if (paymentStatus === 'paid' && payment.status !== 'succeeded') {
            const dbSession = await payment_model_1.Payment.startSession();
            dbSession.startTransaction();
            try {
                // Update payment status
                payment.status = 'succeeded';
                payment.metadata = { ...payment.metadata, stripeData: fullStripeObject };
                await payment.save({ session: dbSession });
                // Booking and Wallet logic removed as requested
                // Send confirmation email
                const user = await payment.populate('userId');
                const userData = user.userId;
                if (userData) {
                    await emailHelper_1.emailHelper.sendEmail({
                        to: userData.email,
                        subject: 'Payment Successful',
                        html: `<p>Hi ${userData.name}, your payment of ${payment.amount} ${payment.currency} was successful.</p>`,
                    });
                }
                await dbSession.commitTransaction();
            }
            catch (error) {
                await dbSession.abortTransaction();
                throw error;
            }
            finally {
                dbSession.endSession();
            }
        }
        else if ((paymentStatus === 'unpaid' || paymentStatus === 'requires_payment_method') &&
            payment.status !== 'failed') {
            payment.status = 'failed';
            await payment.save();
        }
        return payment;
    }
    catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.INTERNAL_SERVER_ERROR, `Payment verification failed: ${errorMessage}`);
    }
};
// ============================================
// FLUTTER STRIPE INTEGRATION METHODS
// ============================================
/**
 * Create Payment Intent for Flutter App
 * Used by flutter_stripe SDK for native mobile payments
 *
 * Supports two modes:
 * 1. NEW CARD: No paymentMethodId → returns clientSecret for Flutter SDK to collect card
 * 2. SAVED CARD: paymentMethodId provided → attaches saved card & auto-confirms off-session
 */
const createPaymentIntent = async (user, payload) => {
    var _a;
    try {
        // Determine payable amount from payload (as Booking is missing)
        const payableAmount = typeof payload.amount === 'number' ? Number(payload.amount.toFixed(2)) : 0;
        if (payableAmount <= 0) {
            throw new ApiError_1.default(http_status_codes_1.StatusCodes.BAD_REQUEST, 'No payable amount found for this payment');
        }
        // Trade-only listings are posted without seller approval, so they must
        // never be paid for. The app's 1-tap checkout sends the product id as
        // `orderId`, so check both places a product id can arrive.
        const candidateProductIds = [
            (_a = payload.metadata) === null || _a === void 0 ? void 0 : _a.productId,
            payload.orderId,
        ]
            .map(id => (id ? String(id) : ''))
            .filter(id => mongoose_1.Types.ObjectId.isValid(id));
        if (candidateProductIds.length) {
            const tradeOnly = await product_model_1.Product.exists({
                _id: { $in: candidateProductIds },
                isTradeOnly: true,
            });
            if (tradeOnly) {
                throw new ApiError_1.default(http_status_codes_1.StatusCodes.BAD_REQUEST, 'This item is listed for trade only and cannot be bought.');
            }
        }
        // Get or create Stripe customer (needed for saved card payments)
        const userData = await user_model_1.User.findById(user.userId);
        if (!userData)
            throw new ApiError_1.default(http_status_codes_1.StatusCodes.NOT_FOUND, 'User not found');
        const userEmail = userData.email;
        const customerId = await getOrCreateStripeCustomer(userData);
        // Build PaymentIntent params
        const intentParams = {
            amount: Math.round(payableAmount * 100), // Convert to cents
            currency: 'eur',
            customer: customerId,
            metadata: {
                userId: user.userId,
                userEmail,
                ...(payload.bookingId && { bookingId: payload.bookingId.toString() }),
                ...(payload.orderId && { orderId: payload.orderId.toString() }),
                ...(payload.tradeOfferId && { tradeOfferId: payload.tradeOfferId.toString() }),
                ...payload.metadata,
            },
        };
        // If paymentMethodId is provided → pay with saved card (off-session)
        if (payload.paymentMethodId) {
            intentParams.payment_method = payload.paymentMethodId;
            intentParams.off_session = true;
            intentParams.confirm = true; // Auto-confirm with saved card
        }
        else {
            // New card → Flutter SDK will collect card details using clientSecret
            intentParams.payment_method_types = ['card'];
        }
        const paymentIntent = await stripe_1.default.paymentIntents.create(intentParams);
        // Create payment record
        await payment_model_1.Payment.create({
            userId: user.userId,
            bookingId: payload.bookingId,
            orderId: payload.orderId,
            tradeOfferId: payload.tradeOfferId,
            userEmail,
            amount: payableAmount,
            currency: 'EUR',
            paymentMethod: 'stripe',
            paymentIntentId: paymentIntent.id,
            status: paymentIntent.status === 'succeeded' ? 'succeeded' : 'pending',
            metadata: {
                userId: user.userId,
                ...(payload.bookingId && { bookingId: payload.bookingId.toString() }),
                ...(payload.orderId && { orderId: payload.orderId.toString() }),
                ...(payload.tradeOfferId && { tradeOfferId: payload.tradeOfferId.toString() }),
                usedSavedCard: !!payload.paymentMethodId,
                ...payload.metadata,
            },
        });
        return {
            clientSecret: paymentIntent.client_secret,
            paymentIntentId: paymentIntent.id,
            amount: payableAmount,
            status: paymentIntent.status,
        };
    }
    catch (error) {
        if (error instanceof ApiError_1.default)
            throw error;
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.INTERNAL_SERVER_ERROR, `Payment Intent creation failed: ${errorMessage}`);
    }
};
/**
 * Create Ephemeral Key for Flutter Stripe SDK
 * Required for customer-scoped operations in flutter_stripe
 */
const createEphemeralKey = async (user, apiVersion = '2025-05-28.basil') => {
    try {
        const userData = await user_model_1.User.findById(user.userId);
        if (!userData) {
            throw new ApiError_1.default(http_status_codes_1.StatusCodes.NOT_FOUND, 'User not found');
        }
        const customerId = await getOrCreateStripeCustomer(userData);
        // Create ephemeral key
        const ephemeralKey = await stripe_1.default.ephemeralKeys.create({ customer: customerId }, { apiVersion: apiVersion });
        return {
            ephemeralKey: ephemeralKey.secret,
        };
    }
    catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.INTERNAL_SERVER_ERROR, `Ephemeral key creation failed: ${errorMessage}`);
    }
};
/**
 * Handle Payment Intent Webhook Events
 * Processes payment_intent.succeeded events from Stripe
 */
const handlePaymentIntentWebhook = async (paymentIntent) => {
    try {
        const payment = await payment_model_1.Payment.findOne({
            paymentIntentId: paymentIntent.id,
        });
        if (!payment) {
            console.error(`Payment not found for Payment Intent: ${paymentIntent.id}`);
            return;
        }
        if (payment.status === 'succeeded') {
            console.log(`Payment already processed: ${paymentIntent.id}`);
            return;
        }
        // Start MongoDB transaction
        const session = await payment_model_1.Payment.startSession();
        session.startTransaction();
        try {
            // Update payment status
            payment.status = 'succeeded';
            payment.metadata = {
                ...payment.metadata,
                processedAt: new Date().toISOString(),
            };
            await payment.save({ session });
            await session.commitTransaction();
            console.log(`Payment processed successfully: ${paymentIntent.id}`);
        }
        catch (error) {
            await session.abortTransaction();
            throw error;
        }
        finally {
            session.endSession();
        }
    }
    catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        console.error(`Webhook processing failed: ${errorMessage}`);
        throw error;
    }
};
// ============================================
// EXISTING METHODS
// ============================================
const getAllPayments = async (user, filterables, pagination) => {
    const { searchTerm, ...filterData } = filterables;
    const { page, skip, limit, sortBy, sortOrder } = paginationHelper_1.paginationHelper.calculatePagination(pagination);
    const andConditions = [];
    // Search functionality
    if (searchTerm) {
        andConditions.push({
            $or: payment_constants_1.paymentSearchableFields.map(field => ({
                [field]: {
                    $regex: searchTerm,
                    $options: 'i',
                },
            })),
        });
    }
    // Filter functionality
    if (Object.keys(filterData).length) {
        andConditions.push({
            $and: Object.entries(filterData).map(([key, value]) => ({
                [key]: value,
            })),
        });
    }
    // Regular users can only see their own payments
    if (user.activeRole === user_1.USER_ROLES.BUYER ||
        user.activeRole === user_1.USER_ROLES.SELLER) {
        andConditions.push({
            userId: new mongoose_1.Types.ObjectId(user.userId),
        });
    }
    const whereConditions = andConditions.length ? { $and: andConditions } : {};
    const [result, total] = await Promise.all([
        payment_model_1.Payment.find(whereConditions)
            .skip(skip)
            .limit(limit)
            .sort({ [sortBy]: sortOrder })
            .populate('userId', 'name email')
            .populate({
            path: 'bookingId',
        }),
        payment_model_1.Payment.countDocuments(whereConditions),
    ]);
    return {
        meta: {
            page,
            limit,
            total,
            totalPages: Math.ceil(total / limit),
        },
        data: result,
    };
};
const getSinglePayment = async (id) => {
    if (!mongoose_1.Types.ObjectId.isValid(id)) {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.BAD_REQUEST, 'Invalid Payment ID');
    }
    const result = await payment_model_1.Payment.findById(id).populate('userId', 'name email');
    if (!result) {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.NOT_FOUND, 'Requested payment not found, please try again with valid id');
    }
    return result;
};
const updatePayment = async (id, payload) => {
    if (!mongoose_1.Types.ObjectId.isValid(id)) {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.BAD_REQUEST, 'Invalid Payment ID');
    }
    const result = await payment_model_1.Payment.findByIdAndUpdate(new mongoose_1.Types.ObjectId(id), { $set: payload }, {
        new: true,
        runValidators: true,
    }).populate('userId', 'name email');
    if (!result) {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.NOT_FOUND, 'Requested payment not found, please try again with valid id');
    }
    return result;
};
const refundPayment = async (id, reason) => {
    var _a, _b, _c;
    if (!mongoose_1.Types.ObjectId.isValid(id)) {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.BAD_REQUEST, 'Invalid Payment ID');
    }
    const payment = await payment_model_1.Payment.findById(id);
    if (!payment) {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.NOT_FOUND, 'Payment not found');
    }
    if (payment.status !== 'succeeded') {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.BAD_REQUEST, 'Only successful payments can be refunded');
    }
    // Process refund via Stripe
    try {
        let refundPaymentIntentId = payment.paymentIntentId;
        const checkoutSessionId = (_a = payment.metadata) === null || _a === void 0 ? void 0 : _a.checkoutSessionId;
        // For checkout payments, paymentIntentId may hold session ID in older records.
        if (checkoutSessionId) {
            const checkoutSession = await stripe_1.default.checkout.sessions.retrieve(checkoutSessionId);
            if (typeof checkoutSession.payment_intent === 'string') {
                refundPaymentIntentId = checkoutSession.payment_intent;
            }
        }
        // Marketplace charges live on the seller's connected account; the
        // reversal has to be issued there, against the seller's balance.
        const refund = await marketplaceCharge_1.MarketplaceCharge.refundMarketplacePayment({
            paymentIntentId: refundPaymentIntentId,
            stripeAccountId: await marketplaceCharge_1.MarketplaceCharge.findChargeAccount({
                paymentIntentId: refundPaymentIntentId,
                recordedAccountId: (_b = payment.metadata) === null || _b === void 0 ? void 0 : _b.stripeAccountId,
                sellerId: (_c = payment.metadata) === null || _c === void 0 ? void 0 : _c.sellerId,
            }),
            amount: payment.amount,
            reason: reason ? 'requested_by_customer' : 'duplicate',
        });
        const dbSession = await payment_model_1.Payment.startSession();
        dbSession.startTransaction();
        let result = null;
        try {
            result = await payment_model_1.Payment.findByIdAndUpdate(id, {
                status: 'refunded',
                refundAmount: payment.amount,
                refundReason: reason,
                metadata: { ...payment.metadata, refundId: refund.id },
            }, { new: true, runValidators: true, session: dbSession }).populate('userId', 'name email');
            // Booking logic removed as requested
            await dbSession.commitTransaction();
        }
        catch (error) {
            await dbSession.abortTransaction();
            throw error;
        }
        finally {
            dbSession.endSession();
        }
        return result;
    }
    catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.INTERNAL_SERVER_ERROR, `Refund failed: ${errorMessage}`);
    }
};
const getMyPayments = async (user, pagination) => {
    const { page, skip, limit, sortBy, sortOrder } = paginationHelper_1.paginationHelper.calculatePagination(pagination);
    const [result, total] = await Promise.all([
        payment_model_1.Payment.find({ userId: new mongoose_1.Types.ObjectId(user.userId) })
            .skip(skip)
            .limit(limit)
            .sort({ [sortBy]: sortOrder })
            .populate('userId', 'name email'),
        payment_model_1.Payment.countDocuments({ userId: new mongoose_1.Types.ObjectId(user.userId) }),
    ]);
    return {
        meta: {
            page,
            limit,
            total,
            totalPages: Math.ceil(total / limit),
        },
        data: result,
    };
};
const generateInvoice = async (id) => {
    if (!mongoose_1.Types.ObjectId.isValid(id)) {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.BAD_REQUEST, 'Invalid Payment ID');
    }
    const payment = await payment_model_1.Payment.findById(id)
        .populate('userId')
        .populate('bookingId');
    if (!payment) {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.NOT_FOUND, 'Payment not found');
    }
    // 1. If it's a Stripe payment, try to get the official receipt URL
    if (payment.paymentIntentId &&
        payment.status === 'succeeded' &&
        payment.paymentMethod === 'stripe') {
        try {
            const pi = await stripe_1.default.paymentIntents.retrieve(payment.paymentIntentId);
            if (pi.latest_charge) {
                const charge = await stripe_1.default.charges.retrieve(pi.latest_charge);
                if (charge.receipt_url) {
                    return charge.receipt_url;
                }
            }
        }
        catch (error) {
            console.error('Failed to fetch stripe receipt:', error);
        }
    }
    // 2. Fallback to custom PDF invoice generation
    return await (0, invoiceHelper_1.generatePDFInvoice)(payment);
};
/**
 * Create Setup Intent to save payment method for future use
 */
const createSetupIntent = async (user) => {
    const userData = await user_model_1.User.findById(user.userId);
    if (!userData)
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.NOT_FOUND, 'User not found');
    const customerId = await getOrCreateStripeCustomer(userData);
    const setupIntent = await stripe_1.default.setupIntents.create({
        customer: customerId,
        payment_method_types: ['card'],
    });
    return {
        clientSecret: setupIntent.client_secret,
    };
};
/**
 * List all saved payment methods for a user
 */
const getMyPaymentMethods = async (user) => {
    var _a;
    const userData = await user_model_1.User.findById(user.userId);
    if (!(userData === null || userData === void 0 ? void 0 : userData.stripeCustomerId))
        return [];
    let paymentMethods;
    let customer;
    try {
        const found = await stripe_1.default.customers.retrieve(userData.stripeCustomerId);
        if (found === null || found === void 0 ? void 0 : found.deleted)
            throw Object.assign(new Error('No such customer'), { code: 'resource_missing' });
        customer = found;
        paymentMethods = await stripe_1.default.paymentMethods.list({
            customer: userData.stripeCustomerId,
            type: 'card',
        });
    }
    catch (err) {
        // A customer from old Stripe keys has no cards here. Forget it, so the
        // next checkout or "add card" makes a fresh one.
        if (!isMissingCustomer(err))
            throw err;
        userData.stripeCustomerId = undefined;
        await userData.save();
        return [];
    }
    const defaultPaymentMethodId = (_a = customer.invoice_settings) === null || _a === void 0 ? void 0 : _a.default_payment_method;
    return paymentMethods.data.map(pm => {
        var _a, _b, _c, _d;
        return ({
            id: pm.id,
            brand: (_a = pm.card) === null || _a === void 0 ? void 0 : _a.brand,
            last4: (_b = pm.card) === null || _b === void 0 ? void 0 : _b.last4,
            expMonth: (_c = pm.card) === null || _c === void 0 ? void 0 : _c.exp_month,
            expYear: (_d = pm.card) === null || _d === void 0 ? void 0 : _d.exp_year,
            isDefault: pm.id === defaultPaymentMethodId,
        });
    });
};
/**
 * Delete a saved payment method
 */
const deletePaymentMethod = async (user, paymentMethodId) => {
    const userData = await user_model_1.User.findById(user.userId);
    if (!(userData === null || userData === void 0 ? void 0 : userData.stripeCustomerId))
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.BAD_REQUEST, 'No stripe customer found');
    // Verify ownership (optional check, Stripe handles detachment but good for safety)
    const pm = await stripe_1.default.paymentMethods.retrieve(paymentMethodId);
    if (pm.customer !== userData.stripeCustomerId) {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.FORBIDDEN, 'Payment method does not belong to this user');
    }
    await stripe_1.default.paymentMethods.detach(paymentMethodId);
    return { success: true };
};
/**
 * Set a payment method as default
 */
const setDefaultPaymentMethod = async (user, paymentMethodId) => {
    const userData = await user_model_1.User.findById(user.userId);
    if (!(userData === null || userData === void 0 ? void 0 : userData.stripeCustomerId))
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.BAD_REQUEST, 'No stripe customer found');
    await stripe_1.default.customers.update(userData.stripeCustomerId, {
        invoice_settings: {
            default_payment_method: paymentMethodId,
        },
    });
    return { success: true };
};
exports.PaymentServices = {
    getAllPayments,
    getSinglePayment,
    updatePayment,
    refundPayment,
    getMyPayments,
    createCheckoutSession,
    verifyCheckoutSession,
    handleWebhook: webhook_service_1.WebhookService.handleWebhook,
    createPaymentIntent,
    createEphemeralKey,
    handlePaymentIntentWebhook,
    generateInvoice,
    createSetupIntent,
    getMyPaymentMethods,
    deletePaymentMethod,
    setDefaultPaymentMethod,
};
