/**
 * Who gets what from one sale, in whole cents. Pure maths: no Stripe, no
 * database, so every rule here can be checked on its own.
 *
 * AREIS keeps the shipping (it buys the label), the tax and its commission.
 * Stripe's fee on the whole payment comes out of the seller's part. The seller
 * is owed only what is left of the item price.
 */

export type SaleSplit = {
  totalCents: number
  itemCents: number
  shippingCents: number
  taxCents: number
  platformFeeCents: number
  stripeFeeCents: number
  sellerNetCents: number
}

export const toCents = (dollars: number): number =>
  Math.round((Number(dollars) || 0) * 100)

/** Stripe's fee at the configured rate, for when the real one is not known yet. */
export const estimateStripeFeeCents = (
  totalCents: number,
  fees: { stripePercent: number; stripeFlatFee: number },
): number =>
  totalCents <= 0
    ? 0
    : Math.round((totalCents * fees.stripePercent) / 100 + fees.stripeFlatFee * 100)

export const splitSale = (input: {
  itemCents: number
  shippingCents: number
  taxCents: number
  platformFeeCents: number
  stripeFeeCents: number
}): SaleSplit => {
  const platformFeeCents = Math.min(input.platformFeeCents, input.itemCents)
  return {
    totalCents: input.itemCents + input.shippingCents + input.taxCents,
    itemCents: input.itemCents,
    shippingCents: input.shippingCents,
    taxCents: input.taxCents,
    platformFeeCents,
    stripeFeeCents: input.stripeFeeCents,
    // On a very cheap item the fees can be more than the price. The seller is
    // then owed nothing; AREIS covers the rest.
    sellerNetCents: Math.max(
      0,
      input.itemCents - platformFeeCents - input.stripeFeeCents,
    ),
  }
}

/**
 * What the seller is still owed once `refundedCents` of the payment has gone
 * back to the buyer. A refund takes the same share from the seller as it takes
 * from the whole payment; a full refund leaves nothing.
 */
export const sellerShareAfterRefund = (
  sellerNetCents: number,
  totalCents: number,
  refundedCents: number,
): number => {
  if (refundedCents <= 0) return sellerNetCents
  if (totalCents <= 0 || refundedCents >= totalCents) return 0
  return Math.floor((sellerNetCents * (totalCents - refundedCents)) / totalCents)
}
