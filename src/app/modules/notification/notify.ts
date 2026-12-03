import { Types } from 'mongoose'
import { NotificationType } from './notification.interface'
import { NotificationServices } from './notification.service'

/**
 * Tell one user about something that happened to them: saves it to their
 * Notifications list, sends it over the socket and as a push notification.
 *
 * Never throws and is not awaited by callers' main flow: a failed
 * notification must not undo a refund, an approval or a bid. Metadata values
 * are sent as strings in the push, so the app reads them the same way from a
 * push and from the list.
 */
export const notifyUser = (
  // Any id shape (string, either ObjectId type, a populated doc's _id).
  userId: string | Types.ObjectId | { toString(): string } | undefined | null,
  title: string,
  content: string,
  type: NotificationType,
  metadata: Record<string, string | number | boolean | undefined | null> = {},
): void => {
  if (!userId) return
  const clean: Record<string, string> = {}
  for (const [key, value] of Object.entries(metadata)) {
    if (value !== undefined && value !== null && value !== '') clean[key] = String(value)
  }
  NotificationServices.createNotification({
    userId: String(userId),
    title,
    content,
    type,
    metadata: clean,
  }).catch(error => {
    console.error(`notifyUser(${type}) failed:`, error?.message || error)
  })
}
