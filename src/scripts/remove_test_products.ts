/**
 * Removes the QA/test listings left on prod before the store review, together
 * with the test activity built on them: products whose title is exactly one
 * of TEST_TITLES, the orders, auction items and trade offers for them, and the
 * records hanging off those (payments, refunds, disputes, reviews, trade votes
 * and settlements, partner earnings). Live streams are kept; the products are
 * only taken out of their inventory / pinned slot.
 *
 * Dry run by default: prints what would go and which accounts are involved.
 * With APPLY=1 every affected document is first written to
 * backups/removed-test-data-<time>.json, then deleted.
 *
 *   node dist/scripts/remove_test_products.js
 *   APPLY=1 node dist/scripts/remove_test_products.js
 */
import fs from 'fs'
import path from 'path'
import mongoose, { Model } from 'mongoose'
import config from '../config'
import { Product } from '../app/modules/product/product.model'
import { Order } from '../app/modules/order/order.model'
import { AuctionItem, LiveStream } from '../app/modules/auction/auction.model'
import { TradeOffer } from '../app/modules/trade/trade.model'
import { TradeVote } from '../app/modules/trade/tradeVote.model'
import { TradeSettlement } from '../app/modules/trade/tradeSettlement.model'
import { Payment } from '../app/modules/payment/payment.model'
import { RefundRequest, DisputeRecord } from '../app/modules/refund/refund.model'
import { Review } from '../app/modules/review/review.model'
import { PartnerEarning } from '../app/modules/partner/partner.model'
import { User } from '../app/modules/user/user.model'

const TEST_TITLES = [
  'QA_Offer_Card',
  'QA_BuyNow_CardyTest item for buy now',
  'Test',
]

const apply = process.env.APPLY === '1'
type Id = mongoose.Types.ObjectId

const ids = (docs: any[]): Id[] => docs.map(d => d._id)

const run = async () => {
  console.log(`== ${apply ? 'APPLYING' : 'dry run (APPLY=1 to remove)'}`)
  await mongoose.connect(config.database_url as string)

  const products = await Product.find({ title: { $in: TEST_TITLES } }).lean()
  const P = ids(products)

  const directOrders = await Order.find({ productId: { $in: P } }).lean()
  const bundled = await Order.find({ bundledWithOrderId: { $in: ids(directOrders) } }).lean()
  const orders = [...directOrders, ...bundled.filter(b => !directOrders.some(o => String(o._id) === String(b._id)))]
  const O = ids(orders)

  const auctionItems = await AuctionItem.find({ productId: { $in: P } }).lean()
  const orderTradeIds = orders.map((o: any) => o.tradeOfferId).filter(Boolean)
  const trades = await TradeOffer.find({
    $or: [
      { _id: { $in: orderTradeIds } },
      { senderProductIds: { $in: P } },
      { receiverProductIds: { $in: P } },
      { senderProductId: { $in: P } },
      { receiverProductId: { $in: P } },
    ],
  }).lean()
  const T = ids(trades)

  const byOrderOrTrade = { $or: [{ orderId: { $in: O } }, { tradeOfferId: { $in: T } }] }
  const dependents: [string, Model<any>, any][] = [
    ['payments', Payment, byOrderOrTrade],
    ['refundRequests', RefundRequest, { orderId: { $in: O } }],
    ['disputes', DisputeRecord, { orderId: { $in: O } }],
    ['reviews', Review, byOrderOrTrade],
    ['tradeVotes', TradeVote, { tradeOfferId: { $in: T } }],
    ['tradeSettlements', TradeSettlement, { tradeOfferId: { $in: T } }],
    ['partnerEarnings', PartnerEarning, byOrderOrTrade],
  ]

  const removal: Record<string, { model: Model<any>; docs: any[] }> = {
    products: { model: Product, docs: products },
    orders: { model: Order, docs: orders },
    auctionItems: { model: AuctionItem, docs: auctionItems },
    tradeOffers: { model: TradeOffer, docs: trades },
  }
  for (const [name, model, filter] of dependents) {
    removal[name] = { model, docs: await model.find(filter).lean() }
  }

  const streams = await LiveStream.find({
    $or: [{ pinnedProductId: { $in: P } }, { inventoryIds: { $in: P } }],
  }).select('_id title status').lean()

  // Who is involved, so a real customer is never caught up in this.
  const userIds = new Set<string>()
  for (const p of products as any[]) userIds.add(String(p.sellerId))
  for (const o of orders as any[]) {
    for (const k of ['buyerId', 'sellerId', 'userId']) if (o[k]) userIds.add(String(o[k]))
  }
  for (const t of trades as any[]) {
    for (const k of ['senderId', 'receiverId']) if (t[k]) userIds.add(String(t[k]))
  }
  const users = await User.find({ _id: { $in: [...userIds] } }).select('email').lean()

  for (const p of products as any[]) console.log(`product ${p._id} "${p.title}" status=${p.status}`)
  for (const [name, { docs }] of Object.entries(removal)) console.log(`== ${name}: ${docs.length}`)
  console.log(`== live streams kept, product taken out of: ${streams.length}`)
  console.log(`== accounts involved: ${users.map((u: any) => u.email).sort().join(', ')}`)

  if (!apply) {
    await mongoose.disconnect()
    return
  }

  const dir = path.join(process.cwd(), 'backups')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `removed-test-data-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
  const backup: Record<string, any[]> = { liveStreamsBefore: await LiveStream.find({ _id: { $in: ids(streams) } }).lean() }
  for (const [name, { docs }] of Object.entries(removal)) backup[name] = docs
  fs.writeFileSync(file, JSON.stringify(backup, null, 2))
  console.log(`== backup written: ${path.relative(process.cwd(), file)}`)

  await LiveStream.updateMany({ pinnedProductId: { $in: P } }, { $unset: { pinnedProductId: 1 } })
  await LiveStream.updateMany({ inventoryIds: { $in: P } }, { $pull: { inventoryIds: { $in: P } } })
  for (const [name, { model, docs }] of Object.entries(removal)) {
    if (!docs.length) continue
    const res = await model.deleteMany({ _id: { $in: ids(docs) } })
    console.log(`removed ${name}: ${res.deletedCount}`)
  }
  await mongoose.disconnect()
}

run().catch(async err => {
  console.error('Failed:', err.message)
  await mongoose.disconnect().catch(() => {})
  process.exit(1)
})
