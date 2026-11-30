"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = __importDefault(require("express"));
const config_1 = __importDefault(require("./config"));
const stripe_1 = __importDefault(require("./config/stripe"));
const webhook_service_1 = require("./app/modules/payment/webhook.service");
const webhook_service_2 = require("./app/modules/subscription/webhook.service");
const seller_service_1 = require("./app/modules/seller/seller.service");
const tradeSettlement_service_1 = require("./app/modules/trade/tradeSettlement.service");
const tradeFulfillment_service_1 = require("./app/modules/trade/tradeFulfillment.service");
const refund_service_1 = require("./app/modules/refund/refund.service");
const shipping_service_1 = require("./app/modules/shipping/shipping.service");
const auctionWinIntent_service_1 = require("./app/modules/auction/auctionWinIntent.service");
const webhookApp = (0, express_1.default)();
webhookApp.post('/webhook', express_1.default.raw({ type: 'application/json' }), async (req, res) => {
    var _a, _b, _c;
    try {
        const sig = req.headers['stripe-signature'];
        if (!sig) {
            res.status(400).json({ error: 'No Stripe signature' });
            return;
        }
        // The platform endpoint and the Connect ("Connected accounts") endpoint
        // each have their own signing secret; accept an event signed by either.
        const secrets = [
            config_1.default.stripe.webhookSecret,
            config_1.default.stripe.connectWebhookSecret,
        ]
            .map(secret => secret === null || secret === void 0 ? void 0 : secret.trim())
            .filter((secret) => Boolean(secret));
        if (!secrets.length) {
            res.status(500).json({ error: 'Webhook secret not configured' });
            return;
        }
        const rawBody = Buffer.isBuffer(req.body)
            ? req.body
            : Buffer.from(req.body, 'utf8');
        let event;
        let lastError;
        for (const secret of secrets) {
            try {
                event = stripe_1.default.webhooks.constructEvent(rawBody, sig, secret);
                break;
            }
            catch (err) {
                lastError = err;
            }
        }
        if (!event) {
            console.error('❌ Webhook Construction Error:', lastError === null || lastError === void 0 ? void 0 : lastError.message);
            res.status(400).json({ error: `Webhook Error: ${lastError === null || lastError === void 0 ? void 0 : lastError.message}` });
            return;
        }
        console.log('✅ Webhook Event Constructed:', event.type, event.account ? `(connected account ${event.account})` : '');
        // Connect account lifecycle — keeps each seller's verification and
        // payout eligibility in step with Stripe without the app having to poll.
        if (event.type === 'account.updated' ||
            event.type === 'account.application.deauthorized') {
            const account = event.data.object;
            if (account === null || account === void 0 ? void 0 : account.id) {
                await seller_service_1.SellerServices.syncByAccountId(account.id).catch(err => console.error('[SellerConnect] account.updated sync failed:', err));
            }
        }
        // Chargebacks. On direct charges the dispute belongs to the seller's
        // connected account and Stripe takes the money from their balance, so
        // ARIES is recording what happened rather than paying for it.
        // `event.account` is the connected account the dispute was raised on.
        if (event.type.startsWith('charge.dispute.')) {
            try {
                await refund_service_1.RefundServices.recordDisputeFromWebhook(event.data.object, event.account);
            }
            catch (err) {
                console.error('[Dispute] Failed to record dispute:', err);
            }
        }
        // Trade settlement: shipping starts only once both sides have paid,
        // and the second payment can land long after the first, so it is
        // driven from here rather than from the request that started it.
        if (event.type === 'payment_intent.succeeded') {
            const intent = event.data.object;
            if (((_a = intent === null || intent === void 0 ? void 0 : intent.metadata) === null || _a === void 0 ? void 0 : _a.purchaseType) === 'trade_settlement' && intent.id) {
                try {
                    const outcome = await tradeSettlement_service_1.TradeSettlementServices.markPartyPaidByIntent(intent.id);
                    if (outcome === null || outcome === void 0 ? void 0 : outcome.settled) {
                        await tradeFulfillment_service_1.TradeFulfillment.startFulfillment(outcome.tradeOfferId);
                    }
                }
                catch (err) {
                    console.error('[TradeSettlement] webhook handling failed:', err);
                }
            }
            // Auction win paid in the app (PaymentSheet on the seller's account).
            if (((_b = intent === null || intent === void 0 ? void 0 : intent.metadata) === null || _b === void 0 ? void 0 : _b.purchaseType) === 'auction_win' && intent.id && event.account) {
                await auctionWinIntent_service_1.AuctionWinIntentServices.fulfillWinIntent(intent.id, event.account).catch(err => console.error('[AuctionWin] webhook fulfil failed:', err === null || err === void 0 ? void 0 : err.message));
            }
            if (((_c = intent === null || intent === void 0 ? void 0 : intent.metadata) === null || _c === void 0 ? void 0 : _c.purchaseType) === 'trade_extra' && intent.id) {
                await tradeSettlement_service_1.TradeSettlementServices.markExtraPaidByIntent(intent.id).catch(err => console.error('[TradeSettlement] extra charge failed:', err));
            }
        }
        const [paymentResult] = await Promise.allSettled([
            webhook_service_1.WebhookService.handleWebhook({
                body: rawBody,
                headers: {
                    'stripe-signature': sig,
                },
            }),
            webhook_service_2.webhookService.processWebhookEvent(event),
        ]);
        if (paymentResult.status === 'rejected' && event.type === 'checkout.session.completed') {
            throw paymentResult.reason;
        }
        res.status(200).json({
            received: true,
            event: event.type,
            message: 'Webhook processed successfully',
        });
    }
    catch (error) {
        res.status(500).json({
            error: error.message,
            event: 'unknown',
        });
    }
});
// Carrier tracking updates (EasyPost or Shippo, whichever SHIPPING_PROVIDER
// names). They need the raw body to check signatures, so they live here with
// the Stripe webhook, before the JSON body parser.
const trackingWebhook = (label) => async (req, res) => {
    try {
        const rawBody = Buffer.isBuffer(req.body)
            ? req.body
            : Buffer.from(req.body || '', 'utf8');
        await shipping_service_1.ShippingServices.handleTrackingWebhook(rawBody, req.headers, req.query);
        res.status(200).json({ received: true });
    }
    catch (error) {
        const status = (error === null || error === void 0 ? void 0 : error.statusCode) || 500;
        console.error(`[${label} webhook]`, status, error === null || error === void 0 ? void 0 : error.message);
        res.status(status).json({ error: (error === null || error === void 0 ? void 0 : error.message) || 'Webhook failed' });
    }
};
webhookApp.post('/webhook/easypost', express_1.default.raw({ type: 'application/json' }), trackingWebhook('EasyPost'));
webhookApp.post('/webhook/shippo', express_1.default.raw({ type: '*/*' }), trackingWebhook('Shippo'));
exports.default = webhookApp;
