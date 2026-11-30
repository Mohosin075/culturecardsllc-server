/**
 * Removes the QA/test listings left on prod before the store review:
 * products whose title is exactly one of TEST_TITLES.
 *
 * Dry run by default: lists each match with its seller and anything that
 * points at it. With APPLY=1 it writes the full documents to
 * backups/removed-products-<time>.json and then deletes only the products
 * nothing points at (no order, auction item, live stream or trade offer), so
 * no order or trade screen loses its product.
 *
 *   node dist/scripts/remove_test_products.js
 *   APPLY=1 node dist/scripts/remove_test_products.js
 */
import fs from 'fs'
import path from 'path'
import mongoose from 'mongoose'
import config from '../config'
import { Product } from '../app/modules/product/product.model'
import { Order } from '../app/modules/order/order.model'
import { AuctionItem, LiveStream } from '../app/modules/auction/auction.model'
import { TradeOffer } from '../app/modules/trade/trade.model'
import { User } from '../app/modules/user/user.model'

const TEST_TITLES = [
  'QA_Offer_Card',
  'QA_BuyNow_CardyTest item for buy now',
  'Test',
]

const apply = process.env.APPLY === '1'

const references = async (id: mongoose.Types.ObjectId) => {
  const [orders, auctionItems, streams, trades] = await Promise.all([
    Order.countDocuments({ productId: id }),
    AuctionItem.countDocuments({ productId: id }),
    LiveStream.countDocuments({ $or: [{ pinnedProductId: id }, { inventoryIds: id }] }),
    TradeOffer.countDocuments({
      $or: [
        { senderProductIds: id },
        { receiverProductIds: id },
        { senderProductId: id },
        { receiverProductId: id },
      ],
    }),
  ])
  return { orders, auctionItems, streams, trades }
}

const run = async () => {
  console.log(`== ${apply ? 'APPLYING' : 'dry run (APPLY=1 to remove)'}`)
  await mongoose.connect(config.database_url as string)

  const products = await Product.find({ title: { $in: TEST_TITLES } }).lean()
  console.log(`== matching products: ${products.length}`)

  const removable: any[] = []
  for (const p of products as any[]) {
    const seller = await User.findById(p.sellerId).select('email').lean()
    const refs = await references(p._id)
    const linked = refs.orders + refs.auctionItems + refs.streams + refs.trades
    console.log(
      `${p._id} "${p.title}" status=${p.status} seller=${(seller as any)?.email || p.sellerId} ` +
        `orders=${refs.orders} auctionItems=${refs.auctionItems} streams=${refs.streams} trades=${refs.trades}` +
        (linked ? '  -> KEPT (still referenced)' : '  -> removable'),
    )
    if (!linked) removable.push(p)
  }

  if (apply && removable.length) {
    const dir = path.join(process.cwd(), 'backups')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, `removed-products-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
    fs.writeFileSync(file, JSON.stringify(removable, null, 2))
    console.log(`== backup written: ${path.relative(process.cwd(), file)}`)
    const res = await Product.deleteMany({ _id: { $in: removable.map(p => p._id) } })
    console.log(`== removed: ${res.deletedCount}`)
  } else {
    console.log(`== ${apply ? 'nothing to remove' : `would remove: ${removable.length}`}`)
  }
  await mongoose.disconnect()
}

run().catch(async err => {
  console.error('Failed:', err.message)
  await mongoose.disconnect().catch(() => {})
  process.exit(1)
})
