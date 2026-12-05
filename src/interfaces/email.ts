export type ISendEmail = {
  to: string
  subject: string
  html: string
  /** Plain-text version. Built from `html` when left out. */
  text?: string
}
