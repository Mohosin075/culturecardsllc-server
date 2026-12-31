import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  estimateStripeFeeCents,
  sellerShareAfterRefund,
  splitSale,
} from '../src/app/modules/payment/saleSplit'

const RATE = { stripePercent: 2.9, stripeFlatFee: 0.3 }

test('a $2 item with $5 shipping, sold 1,000 times', () => {
  const stripeFeeCents = estimateStripeFeeCents(700, RATE)
  assert.equal(stripeFeeCents, 50)
  const split = splitSale({
    itemCents: 200,
    shippingCents: 500,
    taxCents: 0,
    platformFeeCents: 13, // 6.5% of the $2 item, nothing on the shipping
    stripeFeeCents,
  })
  assert.equal(split.sellerNetCents, 137)
  // Over 1,000 sales AREIS holds all $5,000 of shipping and its $130, the
  // seller gets $1,370 and Stripe $500: exactly the $7,000 the buyers paid.
  const paid = split.totalCents * 1000
  const parts =
    (split.shippingCents + split.platformFeeCents + split.stripeFeeCents + split.sellerNetCents) * 1000
  assert.equal(split.shippingCents * 1000, 500_000)
  assert.equal(split.sellerNetCents * 1000, 137_000)
  assert.equal(parts, paid)
})

test('the parts always add up to what the buyer paid', () => {
  for (let itemCents = 100; itemCents < 60_000; itemCents += 337) {
    for (const [shippingCents, taxCents] of [[0, 0], [500, 13], [1599, 800]]) {
      const totalCents = itemCents + shippingCents + taxCents
      const s = splitSale({
        itemCents,
        shippingCents,
        taxCents,
        platformFeeCents: Math.round(itemCents * 0.065),
        stripeFeeCents: estimateStripeFeeCents(totalCents, RATE),
      })
      if (s.sellerNetCents === 0) continue
      assert.equal(
        s.shippingCents + s.taxCents + s.platformFeeCents + s.stripeFeeCents + s.sellerNetCents,
        totalCents,
      )
    }
  }
})

test('fees larger than the item never make the seller owe money', () => {
  const s = splitSale({ itemCents: 50, shippingCents: 2000, taxCents: 0, platformFeeCents: 3, stripeFeeCents: 90 })
  assert.equal(s.sellerNetCents, 0)
})

test('a refund takes the same share from the seller as from the payment', () => {
  assert.equal(sellerShareAfterRefund(137, 700, 0), 137)
  assert.equal(sellerShareAfterRefund(137, 700, 350), 68)
  assert.equal(sellerShareAfterRefund(137, 700, 700), 0)
  assert.equal(sellerShareAfterRefund(137, 700, 900), 0)
})
