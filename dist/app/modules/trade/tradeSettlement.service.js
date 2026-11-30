"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.TradeSettlementServices = exports.payOutCash = exports.markExtraPaidByIntent = exports.createExtraChargeIntent = exports.refundParty = exports.markPartyPaidByIntent = exports.getSettlementStatus = exports.createPartyPaymentIntent = exports.partyNetTotal = exports.getOrCreateSettlement = exports.buildSettlementPlan = exports.getTradeRules = void 0;
const http_status_codes_1 = require("http-status-codes");
const stripe_1 = __importDefault(require("../../../config/stripe"));
const ApiError_1 = __importDefault(require("../../../errors/ApiError"));
const marketplaceCharge_1 = require("../payment/marketplaceCharge");
const settings_model_1 = require("../dashboard/settings.model");
const user_model_1 = require("../user/user.model");
const trade_model_1 = require("./trade.model");
const tradeSettlement_model_1 = require("./tradeSettlement.model");
const EPHEMERAL_KEY_API_VERSION = '2023-10-16';
const round2 = (n) => Number(n.toFixed(2));
const toCents = (dollars) => Math.round(dollars * 100);
const DEFAULT_TRADE_RULES = {
    materialFee: 2,
    paymentWindowHours: 48,
    shipByBusinessDays: 7,
};
/** Admin-editable trade rules; fall back to the client's numbers. */
const getTradeRules = async () => {
    var _a, _b, _c;
    try {
        const settings = (await settings_model_1.SystemSettings.findOne().lean());
        const rules = (settings === null || settings === void 0 ? void 0 : settings.tradeRules) || {};
        return {
            materialFee: (_a = rules.materialFee) !== null && _a !== void 0 ? _a : DEFAULT_TRADE_RULES.materialFee,
            paymentWindowHours: (_b = rules.paymentWindowHours) !== null && _b !== void 0 ? _b : DEFAULT_TRADE_RULES.paymentWindowHours,
            shipByBusinessDays: (_c = rules.shipByBusinessDays) !== null && _c !== void 0 ? _c : DEFAULT_TRADE_RULES.shipByBusinessDays,
        };
    }
    catch (_d) {
        return DEFAULT_TRADE_RULES;
    }
};
exports.getTradeRules = getTradeRules;
const sumValues = (products) => (products || []).reduce((sum, p) => sum + Number((p === null || p === void 0 ? void 0 : p.estValue) || 0), 0);
/**
 * What each side owes, before shipping is quoted.
 *
 * Per the client (#6, #10): each participant pays 4% of what they put in —
 * their items plus any cash they add — and a $2 material fee. Their own
 * labels (to ARIES and back) are added when they open the payment, because
 * quoting needs their address.
 *
 * `offer` must have senderProductIds and receiverProductIds populated.
 */
const buildSettlementPlan = async (offer) => {
    const fees = await marketplaceCharge_1.MarketplaceCharge.getFeeSettings();
    const rules = await (0, exports.getTradeRules)();
    const senderValue = sumValues(offer.senderProductIds);
    const receiverValue = sumValues(offer.receiverProductIds);
    // cashSupplement > 0 means the sender tops up; < 0 means the receiver does.
    const cash = Number(offer.cashSupplement || 0);
    const senderCash = cash > 0 ? Math.abs(cash) : 0;
    const receiverCash = cash < 0 ? Math.abs(cash) : 0;
    const build = (userId, role, itemValue, cashNet, itemCount) => ({
        userId,
        role,
        itemValue,
        feeNet: round2((itemValue + cashNet) * (fees.tradeFeePercentPerSide / 100)),
        cashNet,
        // Packing material is for items sent to ARIES; a cash-only side sends none.
        materialFeeNet: itemCount > 0 ? rules.materialFee : 0,
        inboundLabelNet: 0,
        outboundLabelNet: 0,
        labelsQuoted: false,
        chargeCents: 0,
        status: 'pending',
    });
    return [
        build(offer.senderId, 'sender', senderValue, senderCash, (offer.senderProductIds || []).length),
        build(offer.receiverId, 'receiver', receiverValue, receiverCash, (offer.receiverProductIds || []).length),
    ];
};
exports.buildSettlementPlan = buildSettlementPlan;
const populateItems = (query) => query.populate('senderProductIds').populate('receiverProductIds');
const getOrCreateSettlement = async (offer) => {
    const existing = await tradeSettlement_model_1.TradeSettlement.findOne({ tradeOfferId: offer._id });
    if (existing)
        return existing;
    const parties = await (0, exports.buildSettlementPlan)(offer);
    try {
        return await tradeSettlement_model_1.TradeSettlement.create({
            tradeOfferId: offer._id,
            parties,
            status: 'pending',
        });
    }
    catch (err) {
        // Both traders opened the payment at once; the other request won.
        if ((err === null || err === void 0 ? void 0 : err.code) === 11000) {
            const raced = await tradeSettlement_model_1.TradeSettlement.findOne({ tradeOfferId: offer._id });
            if (raced)
                return raced;
        }
        throw err;
    }
};
exports.getOrCreateSettlement = getOrCreateSettlement;
/** Net dollars this party owes in total, before Stripe's gross-up. */
const partyNetTotal = (p) => round2(p.feeNet +
    p.cashNet +
    (p.materialFeeNet || 0) +
    (p.inboundLabelNet || 0) +
    (p.outboundLabelNet || 0));
exports.partyNetTotal = partyNetTotal;
const ensureCustomer = async (userId) => {
    const user = await user_model_1.User.findById(userId);
    if (!user)
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.NOT_FOUND, 'User not found');
    if (user.stripeCustomerId) {
        // A customer saved under other Stripe keys (e.g. before a switch from
        // test to live) does not exist here; make a fresh one.
        try {
            const existing = await stripe_1.default.customers.retrieve(user.stripeCustomerId);
            if (!(existing === null || existing === void 0 ? void 0 : existing.deleted))
                return user.stripeCustomerId;
        }
        catch (err) {
            if ((err === null || err === void 0 ? void 0 : err.code) !== 'resource_missing')
                throw err;
        }
    }
    const customer = await stripe_1.default.customers.create({
        email: user.email,
        name: user.fullName || user.name || undefined,
        metadata: { areisUserId: user._id.toString() },
    });
    user.stripeCustomerId = customer.id;
    await user.save();
    return customer.id;
};
const describe = (party, intent, customerId, ephemeralKey) => ({
    clientSecret: intent.client_secret,
    ephemeralKey,
    customer: customerId,
    paymentIntentId: intent.id,
    feeAmount: party.feeNet,
    cashAmount: party.cashNet,
    materialFee: party.materialFeeNet || 0,
    shippingAmount: round2((party.inboundLabelNet || 0) + (party.outboundLabelNet || 0)),
    totalAmount: party.chargeCents / 100,
});
/**
 * The payment this user must make to settle their side of the trade.
 *
 * Everything is an ordinary platform charge: the client holds all trade money
 * (fees, labels and the cash difference) until the trade completes (#13), and
 * the cash is passed on to the other trader only then.
 *
 * `quoteLabels` prices this party's two labels; it lives in the fulfillment
 * service, which owns the shipments.
 */
const createPartyPaymentIntent = async (offerId, userId, quoteLabels) => {
    const offer = await populateItems(trade_model_1.TradeOffer.findById(offerId));
    if (!offer) {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.NOT_FOUND, 'Trade offer not found');
    }
    if (offer.status !== 'accepted' || (offer.stage && offer.stage !== 'awaiting_payment')) {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.BAD_REQUEST, 'This trade is not waiting for payment.');
    }
    const settlement = await (0, exports.getOrCreateSettlement)(offer);
    const party = settlement.parties.find(p => p.userId.toString() === userId.toString());
    if (!party) {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.FORBIDDEN, 'You are not part of this trade.');
    }
    if (party.status === 'paid')
        return { alreadyPaid: true };
    // Price this party's shipping (needs their address), then the total.
    const labels = await quoteLabels(offer, party.role);
    party.inboundLabelNet = round2(labels.inbound);
    party.outboundLabelNet = round2(labels.outbound);
    party.labelsQuoted = true;
    const fees = await marketplaceCharge_1.MarketplaceCharge.getFeeSettings();
    party.chargeCents = marketplaceCharge_1.MarketplaceCharge.grossUpForStripe((0, exports.partyNetTotal)(party), fees);
    const customerId = await ensureCustomer(userId);
    const ephemeralKey = await stripe_1.default.ephemeralKeys.create({ customer: customerId }, { apiVersion: EPHEMERAL_KEY_API_VERSION });
    const metadata = {
        purchaseType: 'trade_settlement',
        tradeOfferId: offer._id.toString(),
        tradeCode: offer.tradeCode || '',
        areisTradeRole: party.role,
        areisTradeFeeCents: String(toCents(party.feeNet)),
        areisTradeCashCents: String(toCents(party.cashNet)),
        areisTradeMaterialCents: String(toCents(party.materialFeeNet || 0)),
        areisTradeShippingCents: String(toCents((party.inboundLabelNet || 0) + (party.outboundLabelNet || 0))),
    };
    // Re-use a live platform intent rather than stacking up new ones on retry.
    let intent = null;
    if (party.paymentIntentId && !party.stripeAccountId) {
        try {
            const existing = await stripe_1.default.paymentIntents.retrieve(party.paymentIntentId);
            if (existing.status !== 'canceled' &&
                existing.status !== 'succeeded' &&
                existing.status !== 'processing') {
                intent =
                    existing.amount === party.chargeCents
                        ? existing
                        : await stripe_1.default.paymentIntents.update(existing.id, {
                            amount: party.chargeCents,
                            metadata,
                        });
            }
        }
        catch (_a) {
            intent = null; // stale; make a new one
        }
    }
    if (!intent) {
        intent = await stripe_1.default.paymentIntents.create({
            amount: party.chargeCents,
            currency: 'usd',
            customer: customerId,
            description: `ARIES trade ${offer.tradeCode || offer._id}`,
            metadata,
        });
    }
    party.paymentIntentId = intent.id;
    party.stripeAccountId = undefined;
    settlement.markModified('parties');
    await settlement.save();
    return describe(party, intent, customerId, ephemeralKey.secret);
};
exports.createPartyPaymentIntent = createPartyPaymentIntent;
/** Where both sides stand, for the trade screen. */
const getSettlementStatus = async (offerId) => {
    const settlement = await tradeSettlement_model_1.TradeSettlement.findOne({ tradeOfferId: offerId });
    if (!settlement)
        return null;
    return {
        status: settlement.status,
        parties: settlement.parties.map(p => ({
            userId: p.userId.toString(),
            role: p.role,
            itemValue: p.itemValue,
            feeNet: p.feeNet,
            cashNet: p.cashNet,
            materialFee: p.materialFeeNet || 0,
            inboundLabel: p.inboundLabelNet || 0,
            outboundLabel: p.outboundLabelNet || 0,
            totalAmount: p.chargeCents / 100,
            // What the card network takes: the total was grossed up to cover it.
            processingFee: Math.max(0, Math.round(p.chargeCents -
                Math.round(((p.feeNet || 0) + (p.cashNet || 0) + (p.materialFeeNet || 0) +
                    (p.inboundLabelNet || 0) + (p.outboundLabelNet || 0)) * 100)) / 100),
            refundedAmount: (p.refundedCents || 0) / 100,
            returnShipping: (p.returnShippingCents || 0) / 100,
            // Still owed only until the extra charge is paid.
            owed: p.extraStatus === 'paid' ? 0 : (p.shortfallCents || 0) / 100,
            owedPaid: p.extraStatus === 'paid' && (p.shortfallCents || 0) > 0,
            extraReason: p.extraReason || 'label_difference',
            feeForfeited: !!p.feeForfeited,
            extraDue: p.extraStatus === 'pending' ? (p.extraChargeCents || 0) / 100 : 0,
            status: p.status,
        })),
    };
};
exports.getSettlementStatus = getSettlementStatus;
/**
 * Called from the Stripe webhook. Marks one side paid and reports whether the
 * trade is now fully settled, so the caller can start shipping.
 */
const markPartyPaidByIntent = async (paymentIntentId) => {
    const settlement = await tradeSettlement_model_1.TradeSettlement.findOne({
        'parties.paymentIntentId': paymentIntentId,
    });
    if (!settlement)
        return null;
    const party = settlement.parties.find(p => p.paymentIntentId === paymentIntentId);
    if (!party || party.status === 'paid' || settlement.status === 'cancelled') {
        return {
            settled: settlement.status === 'settled',
            tradeOfferId: settlement.tradeOfferId.toString(),
        };
    }
    party.status = 'paid';
    party.paidAt = new Date();
    const allPaid = settlement.parties.every(p => p.status === 'paid');
    if (allPaid) {
        settlement.status = 'settled';
        settlement.settledAt = new Date();
    }
    settlement.markModified('parties');
    await settlement.save();
    return {
        settled: allPaid,
        tradeOfferId: settlement.tradeOfferId.toString(),
    };
};
exports.markPartyPaidByIntent = markPartyPaidByIntent;
/** Gives part (or all) of a party's payment back. Returns cents refunded. */
const refundParty = async (settlement, role, cents, reason) => {
    const party = settlement.parties.find(p => p.role === role);
    if (!party || party.status !== 'paid' || !party.paymentIntentId)
        return 0;
    const remaining = party.chargeCents - (party.refundedCents || 0);
    const amount = Math.min(Math.max(0, Math.round(cents)), remaining);
    if (amount <= 0)
        return 0;
    const refund = await stripe_1.default.refunds.create({
        payment_intent: party.paymentIntentId,
        amount,
        metadata: {
            tradeOfferId: settlement.tradeOfferId.toString(),
            areisTradeRole: role,
            reason: reason.slice(0, 450),
        },
    });
    party.refundedCents = (party.refundedCents || 0) + amount;
    party.refundIds = [...(party.refundIds || []), refund.id];
    settlement.markModified('parties');
    await settlement.save();
    return amount;
};
exports.refundParty = refundParty;
/**
 * Asks a trader for more money when a label cost more than its estimate
 * (client #9). Returns a payment sheet for the app.
 */
const createExtraChargeIntent = async (offerId, userId) => {
    const settlement = await tradeSettlement_model_1.TradeSettlement.findOne({ tradeOfferId: offerId });
    const party = settlement === null || settlement === void 0 ? void 0 : settlement.parties.find(p => p.userId.toString() === userId.toString());
    if (!settlement || !party) {
        throw new ApiError_1.default(http_status_codes_1.StatusCodes.NOT_FOUND, 'Nothing to pay on this trade.');
    }
    if (party.extraStatus !== 'pending' || !party.extraChargeCents) {
        return { nothingDue: true };
    }
    const customerId = await ensureCustomer(userId);
    const ephemeralKey = await stripe_1.default.ephemeralKeys.create({ customer: customerId }, { apiVersion: EPHEMERAL_KEY_API_VERSION });
    let intent = null;
    if (party.extraPaymentIntentId) {
        try {
            const existing = await stripe_1.default.paymentIntents.retrieve(party.extraPaymentIntentId);
            if (existing.status !== 'canceled' && existing.status !== 'succeeded') {
                intent = existing;
            }
        }
        catch (_a) {
            intent = null;
        }
    }
    if (!intent) {
        intent = await stripe_1.default.paymentIntents.create({
            amount: party.extraChargeCents,
            currency: 'usd',
            customer: customerId,
            description: party.extraReason === 'return_shipping'
                ? 'ARIES trade return shipping'
                : 'ARIES trade shipping adjustment',
            metadata: {
                purchaseType: 'trade_extra',
                tradeOfferId: offerId,
                areisTradeRole: party.role,
            },
        });
        party.extraPaymentIntentId = intent.id;
        settlement.markModified('parties');
        await settlement.save();
    }
    return {
        clientSecret: intent.client_secret,
        ephemeralKey: ephemeralKey.secret,
        customer: customerId,
        paymentIntentId: intent.id,
        feeAmount: 0,
        cashAmount: 0,
        materialFee: 0,
        shippingAmount: party.extraChargeCents / 100,
        totalAmount: party.extraChargeCents / 100,
    };
};
exports.createExtraChargeIntent = createExtraChargeIntent;
const markExtraPaidByIntent = async (paymentIntentId) => {
    const settlement = await tradeSettlement_model_1.TradeSettlement.findOne({
        'parties.extraPaymentIntentId': paymentIntentId,
    });
    const party = settlement === null || settlement === void 0 ? void 0 : settlement.parties.find(p => p.extraPaymentIntentId === paymentIntentId);
    if (!settlement || !party || party.extraStatus === 'paid')
        return;
    party.extraStatus = 'paid';
    settlement.markModified('parties');
    await settlement.save();
};
exports.markExtraPaidByIntent = markExtraPaidByIntent;
/**
 * On completion, passes each cash difference to the trader who receives it.
 * Paid from the platform balance, tied to the original charge so the money is
 * available. A trader with no Stripe account is flagged for a manual payout.
 */
const payOutCash = async (offerId) => {
    const settlement = await tradeSettlement_model_1.TradeSettlement.findOne({ tradeOfferId: offerId });
    if (!settlement)
        return;
    for (const payer of settlement.parties) {
        if (!payer.cashNet || payer.cashNet <= 0)
            continue;
        if (payer.payoutStatus === 'paid' || payer.payoutStatus === 'manual')
            continue;
        const recipient = settlement.parties.find(p => p.role !== payer.role);
        if (!recipient || !payer.paymentIntentId)
            continue;
        try {
            const destination = await marketplaceCharge_1.MarketplaceCharge.requireConnectedAccount(recipient.userId.toString());
            const intent = await stripe_1.default.paymentIntents.retrieve(payer.paymentIntentId);
            const transfer = await stripe_1.default.transfers.create({
                amount: toCents(payer.cashNet),
                currency: 'usd',
                destination,
                source_transaction: intent.latest_charge || undefined,
                metadata: {
                    tradeOfferId: offerId,
                    purpose: 'trade_cash_difference',
                },
            });
            payer.payoutTransferId = transfer.id;
            payer.payoutStatus = 'paid';
        }
        catch (err) {
            console.error('[TradeSettlement] cash payout needs manual handling:', err);
            payer.payoutStatus = 'manual';
        }
    }
    settlement.markModified('parties');
    await settlement.save();
};
exports.payOutCash = payOutCash;
exports.TradeSettlementServices = {
    buildSettlementPlan: exports.buildSettlementPlan,
    getOrCreateSettlement: exports.getOrCreateSettlement,
    createPartyPaymentIntent: exports.createPartyPaymentIntent,
    createExtraChargeIntent: exports.createExtraChargeIntent,
    getSettlementStatus: exports.getSettlementStatus,
    markPartyPaidByIntent: exports.markPartyPaidByIntent,
    markExtraPaidByIntent: exports.markExtraPaidByIntent,
    refundParty: exports.refundParty,
    payOutCash: exports.payOutCash,
    partyNetTotal: exports.partyNetTotal,
    getTradeRules: exports.getTradeRules,
};
