import { fake, newId, outage, pay, refusal, resetStripe, startDatabase, stopDatabase } from './support'
import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import mongoose from 'mongoose'
import config from '../src/config'
import { AuctionItem, LiveStream } from '../src/app/modules/auction/auction.model'
import { AuctionServices } from '../src/app/modules/auction/auction.service'
import { AuctionWinIntentServices } from '../src/app/modules/auction/auctionWinIntent.service'
import { Payment } from '../src/app/modules/payment/payment.model'
import { dashboardService } from '../src/app/modules/dashboard/dashboard.service'
import { SystemSettings } from '../src/app/modules/dashboard/settings.model'
import { PartnerEarning } from '../src/app/modules/partner/partner.model'
import { Order } from '../src/app/modules/order/order.model'
import { OrderServices } from '../src/app/modules/order/order.service'
import { OrderRefundServices } from '../src/app/modules/payment/orderRefund.service'
import { createSaleIntent, resolveSaleAmounts } from '../src/app/modules/payment/platformCharge'
import {
  DEFAULT_PAYOUT_RULES,
  SellerPayoutServices,
  getSellerTrust,
  meetsTrustRules,
} from '../src/app/modules/payment/sellerPayout.service'
import { DisputeRecord, RefundRequest } from '../src/app/modules/refund/refund.model'
import { SellerApplication } from '../src/app/modules/seller/seller.model'
import { runOrderShipDeadlineCheck } from '../src/task/orderShipDeadlineCron'

const db = () => mongoose.connection.db!
let sellerId: mongoose.Types.ObjectId
let buyerId: mongoose.Types.ObjectId

before(startDatabase)
after(stopDatabase)
beforeEach(async () => {
  resetStripe()
  config.stripe.chargeModel = 'separate_transfers'
  await Promise.all(
    ['orders', 'refundrequests', 'disputerecords', 'sellerapplications', 'systemsettings', 'products', 'users', 'payments', 'chats', 'messages', LiveStream.collection.name, AuctionItem.collection.name]
      .map(name => db().collection(name).deleteMany({})),
  )
  sellerId = newId()
  buyerId = newId()
  await db().collection(SellerApplication.collection.name).insertOne({
    userId: sellerId,
    status: 'approved',
    stripe: { accountId: 'acct_seller', chargesEnabled: true, payoutsEnabled: true },
  })
  await db().collection('users').insertMany([
    { _id: buyerId, email: 'buyer@example.test', stripeCustomerId: 'cus_buyer' },
    {
      _id: sellerId, email: 'seller@example.test',
      shipFromAddress: { name: 'S', street1: '2 B St', city: 'Y', state: 'FL', zip: '32801', country: 'US' },
    },
  ])
})

const addProduct = async (price = 2) => {
  const _id = newId()
  await db().collection('products').insertOne({
    _id, sellerId, title: 'Card', buyNowPrice: price, stock: 1, status: 'active', images: [],
  })
  return _id
}

/** A $2 item with $5 shipping bought through AREIS, all the way to the order. */
const buy = async () => {
  const productId = await addProduct()
  const sale = await createSaleIntent({
    buyerId: String(buyerId),
    sellerId: String(sellerId),
    itemSubtotal: 2,
    shipping: 5,
    tax: 0,
    metadata: { productId: String(productId) },
  })
  const charge = pay(sale.paymentIntentId)
  const order: any = await OrderServices.createOrder(orderBody(productId, sale.paymentIntentId))
  return { order, charge, sale, id: String(order._id), productId }
}
const orderBody = (productId: any, paymentIntentId: string, extra: any = {}): any => ({
  buyerId, productId, purchaseType: 'buy_now', totalPaid: 7, paymentIntentId,
  amountDetails: { itemSubtotal: 2, shipping: 5, taxes: 0, processingFee: 0, charityContribution: 0, totalPaid: 7 },
  shippingAddress: { fullName: 'B', street: '1 A St', city: 'X', state: 'TX', postalCode: '75001', zipCode: '75001', country: 'US' },
  ...extra,
})
const read = (id: string): Promise<any> => Order.findById(id).lean() as any
const deliver = (id: string) => Order.updateOne({ _id: id }, { $set: { deliveryConfirmedBy: 'carrier' } })
const payout = async (id: string) => {
  await deliver(id)
  return SellerPayoutServices.releaseIfDue(id)
}

test('AREIS charges the buyer and holds the seller part', async () => {
  const { id, sale } = await buy()
  const { params, options } = fake.calls.intent[0]
  assert.equal(options?.stripeAccount, undefined)
  assert.equal(params.application_fee_amount, undefined)
  assert.equal(params.transfer_data, undefined)
  assert.equal(params.statement_descriptor_suffix, 'MARKETPLACE')
  assert.equal(sale.stripeAccountId, undefined)

  const order = await read(id)
  assert.equal(order.chargeModel, 'separate_transfers')
  assert.equal(order.stripeAccountId, undefined)
  assert.equal(order.transferStatus, 'held')
  assert.equal(order.paymentStatus, 'paid')
  assert.equal(order.amountDetails.shippingHeld, 5)
  assert.equal(order.amountDetails.platformFee, 0.13)
  assert.equal(order.stripeFeeAmount, 0.5)
  assert.equal(order.sellerNetAmount, 1.37)
  assert.equal(fake.transfers.length, 0)
})

test('the app cannot set payout fields or reuse a payment for another item', async () => {
  const productId = await addProduct()
  const other = await addProduct()
  const sale = await createSaleIntent({
    buyerId: String(buyerId), sellerId: String(sellerId), itemSubtotal: 2, shipping: 5, tax: 0,
    metadata: { productId: String(productId), areisItemCents: '99999', areisSaleFeeCents: '0' },
  })
  pay(sale.paymentIntentId)
  await assert.rejects(
    () => OrderServices.createOrder(orderBody(other, sale.paymentIntentId)),
    /different purchase/,
  )
  const order: any = await OrderServices.createOrder(
    orderBody(productId, sale.paymentIntentId, {
      deliveryConfirmedBy: 'carrier', sellerNetAmount: 500, transferStatus: 'transferred',
    }),
  )
  const saved = await read(String(order._id))
  assert.equal(saved.deliveryConfirmedBy, undefined)
  assert.equal(saved.sellerNetAmount, 1.37)
  assert.equal(saved.transferStatus, 'held')
})

test('shipping and tax must add up to the total', () => {
  assert.deepEqual(
    resolveSaleAmounts({ totalAmount: 7.1, itemSubtotal: 2, shipping: 5, tax: 0.1 }),
    { shipping: 5, tax: 0.1 },
  )
  assert.throws(() => resolveSaleAmounts({ totalAmount: 7, itemSubtotal: 2, shipping: 1, tax: 0 }))
  assert.throws(() => resolveSaleAmounts({ totalAmount: 7, itemSubtotal: 2, shipping: 6, tax: -1 }))
  const old = resolveSaleAmounts({ totalAmount: 7.1, itemSubtotal: 2 })
  assert.equal(Math.round((old.shipping + old.tax) * 100), 510)
})

test('nothing is sent before delivery; one transfer after, however often asked', async () => {
  const { id, charge } = await buy()
  assert.equal((await SellerPayoutServices.releaseIfDue(id)).status, 'skipped')
  await deliver(id)
  await Promise.all([1, 2, 3, 4].map(() => SellerPayoutServices.releaseIfDue(id)))
  await SellerPayoutServices.releaseDuePayouts()
  assert.equal(fake.transfers.length, 1)
  const { params } = fake.calls.transfer[0]
  assert.equal(params.amount, 137)
  assert.equal(params.destination, 'acct_seller')
  assert.equal(params.source_transaction, charge.id)
  const order = await read(id)
  assert.equal(order.transferStatus, 'transferred')
  assert.equal(order.transferId, fake.transfers[0].id)
})

test('a seller cannot release their own money; the buyer can', async () => {
  const { id } = await buy()
  await assert.rejects(
    () => OrderServices.updateOrderJourney(id, { status: 'Delivered', description: 'x', timestamp: new Date() } as any, 'delivered', { userId: String(sellerId), isAdmin: false } as any),
    /carrier or the buyer/,
  )
  assert.equal((await SellerPayoutServices.releaseIfDue(id)).status, 'skipped')
  await OrderServices.updateOrderJourney(id, { status: 'Delivered', description: 'x', timestamp: new Date() } as any, 'delivered', { userId: String(buyerId), isAdmin: false })
  assert.equal((await read(id)).deliveryConfirmedBy, 'buyer')
  for (let i = 0; i < 50 && !fake.transfers.length; i++) await new Promise(r => setTimeout(r, 20))
  assert.equal(fake.transfers.length, 1)
})

test('a payout whose answer was lost is found again, not sent twice', async () => {
  const { id } = await buy()
  fake.loseReplyOf.transfer = true
  assert.equal((await payout(id)).status, 'failed')
  assert.equal((await SellerPayoutServices.releaseIfDue(id)).status, 'transferred')
  assert.equal(fake.transfers.length, 1)
})

test('a refused payout is retried and a stale claim is taken over', async () => {
  const { id } = await buy()
  fake.failNext.transfer = refusal('account restricted')
  assert.equal((await payout(id)).status, 'failed')
  assert.match((await read(id)).transferError, /account restricted/)
  await Order.updateOne({ _id: id }, { transferStatus: 'pending', transferCheckedAt: new Date() })
  assert.equal((await SellerPayoutServices.releaseIfDue(id)).status, 'skipped')
  await Order.updateOne({ _id: id }, { transferCheckedAt: new Date(Date.now() - 3600_000) })
  assert.equal((await SellerPayoutServices.releaseIfDue(id)).status, 'transferred')
  assert.equal(fake.transfers.length, 1)
})

test('an estimated Stripe fee is replaced by the real one before paying', async () => {
  const { id, charge } = await buy()
  await Order.updateOne({ _id: id }, { stripeFeeEstimated: true })
  charge.balance_transaction = { fee: 60 }
  await payout(id)
  assert.equal(fake.transfers[0].amount, 127)
  assert.equal((await read(id)).stripeFeeAmount, 0.6)
})

test('full refund before payout: from AREIS, and the payout is cancelled', async () => {
  const { id, order } = await buy()
  const result = await OrderRefundServices.refundOrder(order)
  assert.equal(result.isFull, true)
  const { params, options } = fake.calls.refund[0]
  assert.equal(params.amount, 700)
  assert.equal(options.stripeAccount, undefined)
  assert.equal(params.refund_application_fee, undefined)
  assert.equal((await read(id)).transferStatus, 'reversed')
  assert.equal((await payout(id)).status, 'skipped')
  assert.equal(fake.transfers.length, 0)
  // Asked again: nothing left, so nothing is sent.
  assert.equal((await OrderRefundServices.refundOrder(order)).amount, 0)
  assert.equal(fake.refunds.length, 1)
})

test('partial refund before payout: the seller is sent less', async () => {
  const { id, order } = await buy()
  await OrderRefundServices.refundOrder(order, { amount: 3.5 })
  await payout(id)
  assert.equal(fake.transfers[0].amount, 68)
})

test('full refund after payout: the seller part is taken back first', async () => {
  const { id, order } = await buy()
  await payout(id)
  await OrderRefundServices.refundOrder(order)
  assert.equal(fake.transfers[0].amount_reversed, 137)
  assert.equal(fake.refunds[0].amount, 700)
  assert.equal((await read(id)).transferStatus, 'reversed')
})

test('partial refunds after payout: taken back in proportion, never too much', async () => {
  const { id, order, charge } = await buy()
  await payout(id)
  await OrderRefundServices.refundOrder(order, { amount: 3.5 })
  assert.equal(fake.transfers[0].amount_reversed, 69)
  assert.equal((await read(id)).transferStatus, 'transferred')
  await OrderRefundServices.refundOrder(order, { amount: 3.5 })
  assert.equal(fake.transfers[0].amount_reversed, 137)
  assert.equal(charge.amount_refunded, 700)
  await assert.rejects(() => OrderRefundServices.refundOrder(order, { amount: 1 }), /left to refund/)
})

test('a refund whose answer was lost is not paid twice', async () => {
  const { id, order, charge } = await buy()
  await payout(id)
  fake.loseReplyOf.refund = true
  await assert.rejects(() => OrderRefundServices.refundOrder(order, { amount: 3.5 }))
  await OrderRefundServices.refundOrder(order, { amount: 3.5 })
  assert.equal(charge.amount_refunded, 350)
  assert.equal(fake.transfers[0].amount_reversed, 69)
  assert.equal((await read(id)).refundedAmount, 3.5)
})

test('two refunds at once pay the buyer once', async () => {
  const { order, charge } = await buy()
  const results = await Promise.allSettled([1, 2, 3].map(() => OrderRefundServices.refundOrder(order)))
  assert.ok(results.some(r => r.status === 'fulfilled'))
  assert.equal(charge.amount_refunded, 700)
  assert.equal(fake.refunds.length, 1)
})

test('seller balance too low: no refund unless AREIS agrees to cover it', async () => {
  const { id, order } = await buy()
  await payout(id)
  fake.failNext.reversal = refusal('Insufficient funds in Stripe account')
  await assert.rejects(() => OrderRefundServices.refundOrder(order), /Insufficient/)
  assert.equal(fake.refunds.length, 0)
  fake.failNext.reversal = refusal('Insufficient funds in Stripe account')
  await OrderRefundServices.refundOrder(order, { coverShortfall: true })
  assert.equal(fake.refunds.length, 1)
  assert.match((await read(id)).transferError, /AREIS covered \$1\.37/)
})

test('an open refund request holds the payout', async () => {
  const { id } = await buy()
  await RefundRequest.create({ orderId: id, buyerId, sellerId, reason: 'damaged', requestedAmount: 7 })
  assert.equal((await payout(id)).status, 'skipped')
  await RefundRequest.updateOne({ orderId: id }, { status: 'rejected' })
  assert.equal((await SellerPayoutServices.releaseIfDue(id)).status, 'transferred')
})

test('disputes: open holds, won releases, lost takes the money back once', async () => {
  const dispute = (id: string, status: string): any => ({ id, status, amount: 700 })
  const won = await buy()
  await OrderRefundServices.applyDispute(won.id, dispute('dp_1', 'needs_response'))
  assert.equal((await payout(won.id)).status, 'skipped')
  await OrderRefundServices.applyDispute(won.id, dispute('dp_1', 'won'))
  assert.equal((await read(won.id)).transferStatus, 'transferred')

  const lost = await buy()
  await payout(lost.id)
  await OrderRefundServices.applyDispute(lost.id, dispute('dp_2', 'needs_response'))
  await OrderRefundServices.applyDispute(lost.id, dispute('dp_2', 'lost'))
  await OrderRefundServices.applyDispute(lost.id, dispute('dp_2', 'lost'))
  assert.equal(fake.transfers[1].amount_reversed, 137)
  assert.equal(fake.calls.reversal.length, 1)
  assert.equal(fake.refunds.length, 0)
  assert.equal((await read(lost.id)).transferStatus, 'reversed')
})

test('not shipped in time: the buyer is refunded and nothing reaches the seller', async () => {
  const { id } = await buy()
  await Order.updateOne({ _id: id }, { shipByDate: new Date(Date.now() - 1000) })
  await runOrderShipDeadlineCheck()
  await runOrderShipDeadlineCheck()
  const order = await read(id)
  assert.equal(order.paymentStatus, 'refunded')
  assert.equal(order.deliveryStatus, 'cancelled')
  assert.equal(order.transferStatus, 'reversed')
  assert.equal(fake.refunds.length, 1)
  assert.equal(fake.transfers.length, 0)
})

test('the dashboard lists refunded payments but earns nothing on them', async () => {
  await Payment.deleteMany({})
  const kept = await buy()
  const refunded = await buy()
  const late = await buy()
  // `late` is what a cancelled or never-shipped order leaves: only the order says so.
  for (const [sale, status] of [[kept, 'succeeded'], [refunded, 'refunded'], [late, 'succeeded']] as const) {
    await db().collection('payments').insertOne({
      userId: buyerId, amount: 7, currency: 'usd', status, paymentIntentId: sale.order.paymentIntentId,
      metadata: { purchaseType: 'buy_now' }, createdAt: new Date(), updatedAt: new Date(),
    })
  }
  for (const sale of [refunded, late]) {
    await OrderRefundServices.refundOrder(sale.order)
    await Order.updateOne({ _id: sale.id }, { paymentStatus: 'refunded' })
  }

  const { summary, recentTransactions } = await dashboardService.getPaymentsData({})
  const row = (sale: typeof kept) =>
    recentTransactions.find(t => t.transactionId === sale.order.paymentIntentId)!
  assert.equal(recentTransactions.length, 3)
  assert.equal(row(kept).status, 'Completed')
  for (const sale of [refunded, late]) {
    assert.equal(row(sale).status, 'Refunded')
    assert.equal(row(sale).commission, 0)
    assert.equal(row(sale).breakdown?.refunded, 7)
    assert.equal(row(sale).breakdown?.sellerNet, 0)
  }
  assert.equal(summary.totalRevenue, 7)
  assert.equal(summary.commissionEarned, 0.13)
  assert.equal(summary.pendingPayouts, 1.37)
  assert.equal(summary.completedPayouts, 0)
})

test('one partner commission per order; rows without an order do not clash', async () => {
  await PartnerEarning.createIndexes()
  const partnerId = newId()
  const row = { partnerId, transactionAmount: 10, platformFee: 1, partnerShare: 0.5, ownerShare: 0.5 }
  const orderId = newId()
  await PartnerEarning.create({ ...row, orderId })
  await assert.rejects(PartnerEarning.create({ ...row, orderId }), /E11000/)
  await PartnerEarning.create({ ...row, orderId: newId() })
  const tradeOfferId = newId()
  await PartnerEarning.create({ ...row, tradeOfferId })
  await assert.rejects(PartnerEarning.create({ ...row, tradeOfferId }), /E11000/)
  await PartnerEarning.create({ ...row, tradeOfferId: newId() })
})

test('older orders are still refunded on the seller account they were charged on', async () => {
  const productId = await addProduct()
  const _id = newId()
  await db().collection('orders').insertOne({
    _id, buyerId, sellerId, productId, purchaseType: 'buy_now', paymentStatus: 'paid', deliveryStatus: 'pending',
    paymentIntentId: 'pi_old', stripeAccountId: 'acct_seller', shipByDate: new Date(Date.now() - 1000),
    amountDetails: { itemSubtotal: 2, shipping: 5, taxes: 0, processingFee: 0, charityContribution: 0, totalPaid: 7 },
    shippingAddress: { fullName: 'B', street: '1 A St', city: 'X', state: 'TX', postalCode: '75001', zipCode: '75001', country: 'US' },
    totalPaid: 7, trackingDetails: { journeyUpdates: [] },
  })
  fake.intents.set('pi_old', { id: 'pi_old', account: 'acct_seller', status: 'succeeded', amount: 700 })
  await runOrderShipDeadlineCheck()
  const { params, options } = fake.calls.refund[0]
  assert.equal(options.stripeAccount, 'acct_seller')
  assert.equal(params.payment_intent, 'pi_old')
  assert.equal(params.refund_application_fee, true)
  assert.equal((await read(String(_id))).paymentStatus, 'refunded')
  // And they are never paid out a second time.
  assert.equal((await payout(String(_id))).status, 'skipped')
})

test('direct mode still charges on the seller account', async () => {
  config.stripe.chargeModel = 'direct'
  const productId = await addProduct()
  const sale = await createSaleIntent({
    buyerId: String(buyerId), sellerId: String(sellerId), itemSubtotal: 2, shipping: 5, tax: 0,
    metadata: { productId: String(productId) },
  }).catch(error => error)
  // The seller account needs its own customer; what matters is where it went.
  assert.equal(fake.calls.intent[0]?.options?.stripeAccount, 'acct_seller', String(sale))
  assert.equal(fake.calls.intent[0].params.application_fee_amount, 513)
})

test('trusted sellers: 500 proven deliveries with few refunds and disputes', async () => {
  const ok = { delivered: 500, sales: 510, refunded: 5, disputed: 1 }
  const rules = DEFAULT_PAYOUT_RULES
  assert.equal(meetsTrustRules(ok, rules).trusted, true)
  assert.equal(meetsTrustRules({ ...ok, delivered: 499 }, rules).trusted, false)
  assert.equal(meetsTrustRules({ ...ok, refunded: 20 }, rules).trusted, false)
  assert.equal(meetsTrustRules({ ...ok, disputed: 6 }, rules).trusted, false)
  assert.equal(meetsTrustRules(ok, { ...rules, trustedSellerEnabled: false }).trusted, false)

  const { id } = await buy()
  await Order.updateOne({ _id: id }, { 'shipment.trackingStatus': 'in_transit' })
  assert.equal((await SellerPayoutServices.releaseIfDue(id)).status, 'skipped')

  const past = (extra: any) => ({
    _id: newId(), buyerId, sellerId, purchaseType: 'buy_now', paymentStatus: 'paid', deliveryStatus: 'delivered', ...extra,
  })
  // The seller's own word does not count towards the 500.
  await db().collection('orders').insertMany(Array.from({ length: 500 }, () => past({})))
  assert.equal((await getSellerTrust(String(sellerId), rules)).deliveredSales, 0)
  await db().collection('orders').insertMany(
    Array.from({ length: 500 }, () => past({ deliveryConfirmedBy: 'carrier' })),
  )
  assert.equal((await getSellerTrust(String(sellerId), rules)).trusted, true)
  assert.equal((await SellerPayoutServices.releaseIfDue(id)).status, 'transferred')
  assert.equal(await DisputeRecord.countDocuments({}), 0)
})

/** A $20 lot whose timer has run out, won by the buyer. */
const endAuction = async () => {
  const productId = await addProduct(20)
  const streamId = newId()
  const lotId = newId()
  await db().collection(LiveStream.collection.name).insertOne({ _id: streamId, sellerId, title: 'Show', status: 'live', agoraChannelName: String(streamId) })
  await db().collection(AuctionItem.collection.name).insertOne({
    _id: lotId, streamId, productId, status: 'active', startingBid: 1, currentBid: 20, highestBidderId: buyerId, endsAt: new Date(Date.now() - 60_000),
  })
  await AuctionServices.completeAuction(String(lotId), String(sellerId))
  return lotId
}
const ADDRESS = { fullName: 'B', street: '1 A St', city: 'X', state: 'TX', postalCode: '75001', country: 'US' }

test('an auction win paid with a saved card is charged by AREIS and held', async () => {
  await db().collection('users').updateOne({ _id: buyerId }, {
    $set: { shipFromAddress: { name: 'B', street1: '1 A St', city: 'X', state: 'TX', zip: '75001', country: 'US' } },
  })
  fake.savedCard = 'pm_1'
  await endAuction()
  const { params, options } = fake.calls.intent[0]
  assert.equal(options.stripeAccount, undefined)
  const order: any = await Order.findOne({ purchaseType: 'auction_win' }).lean()
  assert.equal(order.transferStatus, 'held')
  assert.equal(order.amountDetails.platformFee, 1.3)
  assert.equal(Math.round(order.amountDetails.totalPaid * 100), params.amount)
  assert.equal(order.amountDetails.shippingHeld, order.amountDetails.shipping)
})

test('an auction win paid in the app is charged by AREIS and makes one order', async () => {
  await endAuction()
  const session = fake.calls.session[0]
  assert.equal(session.options.stripeAccount, undefined)
  assert.equal(session.params.payment_intent_data.application_fee_amount, undefined)
  const payment: any = await Payment.findOne({ 'metadata.purchaseType': 'auction_win' }).lean()
  assert.equal(payment.metadata.stripeAccountId, undefined)

  // Paid from the first form even though the buyer opened a second one after.
  const first = await AuctionWinIntentServices.createWinIntent(String(buyerId), String(payment._id), ADDRESS)
  assert.equal(first.stripeAccountId, undefined)
  await Payment.updateOne({ _id: payment._id }, { $set: { 'metadata.sheetIntentId': 'pi_newer' } })
  pay(first.paymentIntentId)
  await AuctionWinIntentServices.fulfillWinIntent(first.paymentIntentId)
  await AuctionWinIntentServices.fulfillWinIntent(first.paymentIntentId)
  const orders: any[] = await Order.find({ purchaseType: 'auction_win' }).lean()
  assert.equal(orders.length, 1)
  assert.equal(orders[0].transferStatus, 'held')
  assert.equal(orders[0].chargeModel, 'separate_transfers')
  await payout(String(orders[0]._id))
  assert.equal(fake.transfers[0].amount, Math.round(orders[0].sellerNetAmount * 100))
})

test('a win cannot be settled with a payment made for something else', async () => {
  await endAuction()
  const payment: any = await Payment.findOne({ 'metadata.purchaseType': 'auction_win' }).lean()
  fake.intents.set('pi_other', {
    id: 'pi_other', status: 'succeeded', amount: 100, amount_received: 100,
    metadata: { purchaseType: 'auction_win', paymentRecordId: String(payment._id) },
  })
  await assert.rejects(() => AuctionWinIntentServices.fulfillWinIntent('pi_other'), /was not made for/)
  assert.equal(await Order.countDocuments({}), 0)
})

test('admins can release early or change the rule; an outage leaves it retryable', async () => {
  const first = await buy()
  fake.failNext.transfer = outage()
  await assert.rejects(() => SellerPayoutServices.releaseByAdmin(first.id, String(newId())))
  await SellerPayoutServices.releaseByAdmin(first.id, String(newId()))
  assert.equal(fake.transfers.length, 1)
  await assert.rejects(() => SellerPayoutServices.releaseByAdmin(first.id, String(newId())), /already/)

  const second = await buy()
  await SystemSettings.updateOne({}, { $set: { 'payoutRules.releaseTrigger': 'in_transit' } }, { upsert: true })
  await Order.updateOne({ _id: second.id }, { 'shipment.trackingStatus': 'in_transit' })
  assert.equal(await SellerPayoutServices.releaseDuePayouts(), 1)
})
