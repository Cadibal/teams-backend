const { getMessaging } = require('firebase-admin/messaging');
const { getFirebaseApp } = require('../config/firebase');
const User = require('../models/User');

async function sendPushToEmails({
  recipientEmails = [],
  title,
  body,
  data = {},
}) {
  try {
    const cleanEmails = Array.from(
      new Set(
        recipientEmails
          .filter((e) => typeof e === 'string' && e.includes('@'))
          .map((e) => e.trim().toLowerCase())
      )
    );
    if (cleanEmails.length === 0) return;

    const recipients = await User.find({
      email: { $in: cleanEmails },
      fcmTokens: { $exists: true, $ne: [] },
    }).select('_id fcmTokens');

    const tokens = [];
    for (const r of recipients) {
      for (const t of r.fcmTokens || []) {
        if (t) tokens.push(t);
      }
    }
    if (tokens.length === 0) return;

    const preview =
      String(body || '').length > 110
        ? `${String(body).slice(0, 107)}...`
        : String(body || '');
    const messaging = getMessaging(getFirebaseApp());

    for (let i = 0; i < tokens.length; i += 500) {
      const batch = tokens.slice(i, i + 500);
      const response = await messaging.sendEachForMulticast({
        tokens: batch,
        notification: {
          title: String(title || 'Cadibal Teams'),
          body: preview,
        },
        data: {
          ...Object.fromEntries(
            Object.entries(data).map(([k, v]) => [k, String(v ?? '')])
          ),
          url: data.url || '/dashboard',
        },
        webpush: {
          notification: {
            icon: '/IMG_0007.PNG',
            badge: '/IMG_0007.PNG',
          },
          fcmOptions: {
            link: data.url || '/dashboard',
          },
        },
      });

      const invalidTokens = [];
      response.responses.forEach((res, idx) => {
        const code = res.error?.code || '';
        if (
          !res.success &&
          (code === 'messaging/registration-token-not-registered' ||
            code === 'messaging/invalid-registration-token')
        ) {
          invalidTokens.push(batch[idx]);
        }
      });

      if (invalidTokens.length > 0) {
        await User.updateMany(
          { fcmTokens: { $in: invalidTokens } },
          { $pull: { fcmTokens: { $in: invalidTokens } } }
        );
      }
    }
  } catch (error) {
    console.error('FCM push warning:', error.code || error.message);
  }
}

module.exports = { sendPushToEmails };
