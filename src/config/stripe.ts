import Stripe from 'stripe'
import config from '.'

const stripe = new Stripe(config.stripe.stripeSecretKey as string, {
  apiVersion: '2025-05-28.basil' as any,
})

export default stripe

/**
 * Apps and the web pay with the publishable key this server hands out. A key
 * from another account or mode makes every card form fail, so say so at start.
 * Returns the problem, or null when the two keys belong together.
 */
export const stripeKeyProblem = (
  secret = config.stripe.stripeSecretKey || '',
  publishable = config.stripe.publishableKey,
): string | null => {
  if (!publishable) {
    return 'STRIPE_PUBLISHABLE_KEY is not set. Apps fall back to their built-in key, which must be from the same Stripe account as STRIPE_API_SECRET.'
  }
  // Keys look like sk_live_51<account>…; the part after the mode names the account.
  const parts = (key: string) => key.match(/^(?:sk|rk|pk)_(test|live)_(51\w{14})/)
  const s = parts(secret)
  const p = parts(publishable)
  if (!s || !p) return null
  if (s[1] !== p[1]) {
    return `Stripe keys do not match: the secret key is ${s[1]}, the publishable key is ${p[1]}.`
  }
  return s[2] === p[2]
    ? null
    : 'Stripe keys do not match: STRIPE_API_SECRET and STRIPE_PUBLISHABLE_KEY are from different accounts.'
}
