import cron from 'node-cron'
import { SellerPayoutServices } from '../app/modules/payment/sellerPayout.service'

let running = false

/**
 * Every 10 minutes: pays sellers whose orders are due and retries payouts that
 * failed. Delivery events pay right away; this catches whatever they missed.
 * It looks at each order's own charge model, so it keeps paying out held orders
 * even after STRIPE_CHARGE_MODEL is switched back to `direct`.
 */
export const startSellerPayoutCron = (): void => {
  cron.schedule('*/10 * * * *', async () => {
    if (running) return
    running = true
    try {
      const paid = await SellerPayoutServices.releaseDuePayouts()
      if (paid) console.log(`[SellerPayoutCron] Paid ${paid} seller payout(s).`)
    } catch (error) {
      console.error('[SellerPayoutCron] Run failed:', error)
    } finally {
      running = false
    }
  })
  console.log('⏰ Seller payout cron scheduled (every 10 minutes)')
}
