import admin from 'firebase-admin'
import config from '../config'

const serviceAccountJson = Buffer.from(
  config.firebase_service_account_base64!,
  'base64',
).toString('utf8')
const serviceAccount = JSON.parse(serviceAccountJson)

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount as admin.ServiceAccount),
})

type NotificationData = { [key: string]: string }

/**
 * Push titles read like a sentence: no trailing emoji (some phones show them
 * as empty boxes) and no ALL-CAPS chat labels such as "LABEL READY".
 */
export const cleanPushTitle = (title: string): string => {
  let t = (title || '').replace(/[\s\p{Extended_Pictographic}\u{FE0F}\u{200D}\u{2600}-\u{27BF}]+$/u, '').trim()
  if (t && t === t.toUpperCase() && /[A-Z]/.test(t)) {
    t = t.charAt(0) + t.slice(1).toLowerCase()
    t = t.replace(/\bareis\b/gi, 'AREIS')
  }
  return t || 'AREIS'
}

export const sendPushNotification = async (
  deviceToken: string,
  title: string,
  body: string,
  data: NotificationData,
  icon?: string,
  threadId?: string,
) => {
  // Device tokens are credentials for pushing to a phone: log only a hint.
  const tokenHint = typeof deviceToken === 'string' ? `…${deviceToken.slice(-6)}` : 'unknown'
  console.log('Sending push notification to device', tokenHint, 'type:', (data as any)?.type ?? 'n/a')
  const message: admin.messaging.Message = {
    token: deviceToken,
    notification: { title: cleanPushTitle(title), body },
    data,
    android: {
      priority: 'high',
      notification: {
        channelId: 'high_importance_channel',
        sound: 'default',
        ...(icon && { icon }),
      },
    },
    apns: {
      headers: {
        'apns-priority': '10',
      },
      payload: {
        aps: {
          sound: 'default',
          'mutable-content': 1,
          // Notifications with the same thread (one chat) stack together.
          ...(threadId && { 'thread-id': threadId }),
        },
      },
    },
  }

  try {
    const response = await admin.messaging().send(message)
    console.log('Successfully sent message:', response)
  } catch (error: any) {
    console.error('Error sending message:', error?.message, error)
  }
}
