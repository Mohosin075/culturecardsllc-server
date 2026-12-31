import express, { Request, Response } from 'express'
import config from './config'
import stripe from './config/stripe'
import { WebhookService } from './app/modules/payment/webhook.service'
import { webhookService as subscriptionWebhookService } from './app/modules/subscription/webhook.service'
import { SellerServices } from './app/modules/seller/seller.service'
import { TradePayoutServices } from './app/modules/trade/tradePayout.service'
import { TradeSettlementServices } from './app/modules/trade/tradeSettlement.service'
import { TradeFulfillment } from './app/modules/trade/tradeFulfillment.service'
import { RefundServices } from './app/modules/refund/refund.service'
import { ShippingServices } from './app/modules/shipping/shipping.service'
import { AuctionWinIntentServices } from './app/modules/auction/auctionWinIntent.service'
import { isPlatformSale } from './app/modules/payment/platformCharge'

const webhookApp = express()

webhookApp.post(
  '/webhook',
  express.raw({ type: 'application/json' }),
  async (req: Request, res: Response): Promise<void> => {
    try {
      const sig = req.headers['stripe-signature'] as string

      if (!sig) {
        res.status(400).json({ error: 'No Stripe signature' })
        return
      }

      // The platform endpoint and the Connect ("Connected accounts") endpoint
      // each have their own signing secret; accept an event signed by either.
      const secrets = [
        config.stripe.webhookSecret,
        config.stripe.connectWebhookSecret,
      ]
        .map(secret => secret?.trim())
        .filter((secret): secret is string => Boolean(secret))

      if (!secrets.length) {
        res.status(500).json({ error: 'Webhook secret not configured' })
        return
      }

      const rawBody = Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.from(req.body, 'utf8')

      let event
      let lastError: any
      for (const secret of secrets) {
        try {
          event = stripe.webhooks.constructEvent(rawBody, sig, secret)
          break
        } catch (err: any) {
          lastError = err
        }
      }
      if (!event) {
        console.error('❌ Webhook Construction Error:', lastError?.message)
        res.status(400).json({ error: `Webhook Error: ${lastError?.message}` })
        return
      }
      console.log(
        '✅ Webhook Event Constructed:',
        event.type,
        event.account ? `(connected account ${event.account})` : '',
      )

      // Connect account lifecycle — keeps each seller's verification and
      // payout eligibility in step with Stripe without the app having to poll.
      if (
        event.type === 'account.updated' ||
        event.type === 'account.application.deauthorized'
      ) {
        const account = event.data.object as { id?: string }
        if (account?.id) {
          await SellerServices.syncByAccountId(account.id).catch(err =>
            console.error('[SellerConnect] account.updated sync failed:', err),
          )
          await TradePayoutServices.syncByAccountId(account.id).catch(err =>
            console.error('[TradePayout] account.updated sync failed:', err),
          )
        }
      }

      // Chargebacks. On direct charges the dispute belongs to the seller's
      // connected account and Stripe takes the money from their balance, so
      // AREIS is recording what happened rather than paying for it. On sales
      // AREIS charged, Stripe takes it from AREIS, so the seller's payout is
      // stopped, and taken back if the dispute is lost.
      // `event.account` is the connected account the dispute was raised on.
      if (event.type.startsWith('charge.dispute.')) {
        try {
          await RefundServices.recordDisputeFromWebhook(
            event.data.object as any,
            (event as any).account,
          )
        } catch (err) {
          console.error('[Dispute] Failed to record dispute:', err)
          // AREIS's own money: have Stripe send it again.
          if (!(event as any).account) throw err
        }
      }

      // Trade settlement: shipping starts only once both sides have paid,
      // and the second payment can land long after the first, so it is
      // driven from here rather than from the request that started it.
      if (event.type === 'payment_intent.succeeded') {
        const intent = event.data.object as { id?: string; metadata?: any }
        if (intent?.metadata?.purchaseType === 'trade_settlement' && intent.id) {
          try {
            const outcome =
              await TradeSettlementServices.markPartyPaidByIntent(intent.id)
            if (outcome?.settled) {
              await TradeFulfillment.startFulfillment(outcome.tradeOfferId)
            }
          } catch (err) {
            console.error('[TradeSettlement] webhook handling failed:', err)
          }
        }
        // Auction win paid in the app (PaymentSheet), on the seller's account
        // or on AREIS's own.
        if (
          intent?.metadata?.purchaseType === 'auction_win' &&
          intent.id &&
          ((event as any).account || isPlatformSale(intent))
        ) {
          await AuctionWinIntentServices.fulfillWinIntent(intent.id, (event as any).account).catch(err =>
            console.error('[AuctionWin] webhook fulfil failed:', err?.message),
          )
        }
        if (intent?.metadata?.purchaseType === 'trade_extra' && intent.id) {
          await TradeSettlementServices.markExtraPaidByIntent(intent.id).catch(
            err => console.error('[TradeSettlement] extra charge failed:', err),
          )
        }
      }

      const [paymentResult] = await Promise.allSettled([
        WebhookService.handleWebhook({
          body: rawBody,
          headers: {
            'stripe-signature': sig,
          },
        }),
        subscriptionWebhookService.processWebhookEvent(event),
      ])

      if (paymentResult.status === 'rejected' && event.type === 'checkout.session.completed') {
        throw paymentResult.reason
      }

      res.status(200).json({
        received: true,
        event: event.type,
        message: 'Webhook processed successfully',
      })
    } catch (error: any) {
      res.status(500).json({
        error: error.message,
        event: 'unknown',
      })
    }
  },
)

// Carrier tracking updates (EasyPost or Shippo, whichever SHIPPING_PROVIDER
// names). They need the raw body to check signatures, so they live here with
// the Stripe webhook, before the JSON body parser.
const trackingWebhook = (label: string) => async (
  req: Request,
  res: Response,
): Promise<void> => {
  try {
    const rawBody = Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.from(req.body || '', 'utf8')
    await ShippingServices.handleTrackingWebhook(rawBody, req.headers, req.query)
    res.status(200).json({ received: true })
  } catch (error: any) {
    const status = error?.statusCode || 500
    console.error(`[${label} webhook]`, status, error?.message)
    res.status(status).json({ error: error?.message || 'Webhook failed' })
  }
}

webhookApp.post(
  '/webhook/easypost',
  express.raw({ type: 'application/json' }),
  trackingWebhook('EasyPost'),
)

webhookApp.post(
  '/webhook/shippo',
  express.raw({ type: '*/*' }),
  trackingWebhook('Shippo'),
)

export default webhookApp
