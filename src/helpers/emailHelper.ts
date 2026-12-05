import { Resend } from 'resend'
import config from '../config'
import { ISendEmail } from '../interfaces/email'

const resend = config.email.resend_api_key
  ? new Resend(config.email.resend_api_key)
  : null

/**
 * Every template is a bare `<body>` with no plain-text part. Some inboxes
 * (temporary mail, strict filters, text-only clients) then show an empty
 * message, so the code inside never reaches the person. Send a complete HTML
 * document and a plain-text copy of it.
 */
const toDocument = (html: string) => {
  if (/<html[\s>]/i.test(html)) return html
  const body = /<body[\s>]/i.test(html) ? html.trim() : `<body>${html}</body>`
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>${body}</html>`
}

const ENTITIES: Record<string, string> = {
  '&nbsp;': ' ',
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
}

const toText = (html: string) =>
  html
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<img[^>]*alt="([^"]*)"[^>]*>/gi, '')
    .replace(/<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, '$2 ($1)')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|tr|li|table)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(nbsp|amp|lt|gt|quot|#39);/g, m => ENTITIES[m] ?? m)
    .replace(/[ \t]+/g, ' ')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .join('\n\n')

const sendEmail = async (values: ISendEmail) => {
  const html = toDocument(values.html)
  const text = values.text ?? toText(values.html)

  const fromName = 'AREIS'
  const fromEmail = config.email.from || 'no-reply@areisco.com'

  if (!resend) {
    console.error('❌ RESEND_API_KEY is not configured in environment variables.')
    return
  }

  try {
    const resendFromEmail =
      fromEmail.includes('@gmail.com') ||
      fromEmail.includes('@yahoo.com') ||
      fromEmail.includes('@hotmail.com')
        ? 'onboarding@resend.dev'
        : fromEmail

    let formattedFrom = `"${fromName}" <${resendFromEmail}>`

    let response = await resend.emails.send({
      from: formattedFrom,
      to: values.to,
      subject: values.subject,
      html,
      text,
    })

    if (response.error && response.error.message.includes('domain is not verified')) {
      console.warn(
        `⚠️ Domain for ${fromEmail} is not verified on Resend yet. Retrying with onboarding@resend.dev for testing...`,
      )
      formattedFrom = `"${fromName}" <onboarding@resend.dev>`
      response = await resend.emails.send({
        from: formattedFrom,
        to: values.to,
        subject: values.subject,
        html,
      text,
      })
    }

    if (response.error) {
      console.error('❌ Resend email failed:', response.error.message)
    } else {
      console.log('✅ Mail sent successfully via Resend:', response.data?.id)
    }
  } catch (error) {
    console.error('❌ Error sending email with Resend:', error)
  }
}

export const emailHelper = {
  sendEmail,
  toDocument,
  toText,
}
