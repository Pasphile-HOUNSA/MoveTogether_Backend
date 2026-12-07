const db = require('../config/database');
const { sendEmail } = require('./mailer');
const SmsService = require('./smsService');

// Clients SSE connectés indexés par iduser -> Set<res>
const sseClientsByUser = new Map();

const TYPE_PREF_COLUMN = {
  reservation: 'notif_reservation',
  rappel: 'notif_rappel',
  annulation: 'notif_annulation',
  message: 'notif_message',
  avis: 'notif_avis',
};

/**
 * Enregistre une connexion SSE pour recevoir les événements en temps réel
 */
function registerSseClient(iduser, res) {
  const key = Number(iduser);
  if (!sseClientsByUser.has(key)) {
    sseClientsByUser.set(key, new Set());
  }
  sseClientsByUser.get(key).add(res);
}

function unregisterSseClient(iduser, res) {
  const key = Number(iduser);
  const clients = sseClientsByUser.get(key);
  if (!clients) return;
  clients.delete(res);
  if (clients.size === 0) {
    sseClientsByUser.delete(key);
  }
}

/**
 * Pousse un événement temps réel (SSE) vers tous les onglets ouverts d'un utilisateur
 */
function pushRealtimeEvent(iduser, eventName, payload) {
  const clients = sseClientsByUser.get(Number(iduser));
  if (!clients || clients.size === 0) return;

  const data = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of clients) {
    try {
      res.write(data);
    } catch {
      unregisterSseClient(iduser, res);
    }
  }
}

/**
 * Récupère (ou initialise avec les valeurs par défaut) les préférences d'un utilisateur (8.3)
 */
async function getOrCreatePreferences(iduser) {
  const existing = await db.query(
    'SELECT * FROM notification_preferences WHERE iduser = $1',
    [iduser]
  );

  if (existing.rows.length > 0) {
    return existing.rows[0];
  }

  const inserted = await db.query(
    `INSERT INTO notification_preferences (iduser)
     VALUES ($1)
     ON CONFLICT (iduser) DO UPDATE SET updated_at = NOW()
     RETURNING *`,
    [iduser]
  );

  return inserted.rows[0];
}

/**
 * Envoie une notification multicanal en respectant les préférences utilisateur (8.2 & 8.3)
 */
async function notifyUser({
  iduser,
  type = 'systeme',
  titre = 'Notification MoveTogether',
  message,
  lien = '/notifications',
  idtrajet = null,
  idres = null,
  emailSubject = null,
  emailHtml = null,
}) {
  if (!iduser || !message) return null;

  try {
    const prefs = await getOrCreatePreferences(iduser);

    // Si l'utilisateur s'est désabonné de tout, on bloque les notifications non critiques
    if (prefs.desabonne_tout) {
      return null;
    }

    const prefCol = TYPE_PREF_COLUMN[type];
    if (prefCol && prefs[prefCol] === false) {
      return null;
    }

    let savedNotification = null;

    // 1. Canal In-App (+ push SSE temps réel)
    if (prefs.canal_in_app) {
      const insertRes = await db.query(
        `INSERT INTO notification (iduser, idtrajet, idres, type, titre, message, lien, lu, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, false, NOW())
         RETURNING *`,
        [iduser, idtrajet, idres, type, titre, message, lien]
      );
      savedNotification = insertRes.rows[0];

      pushRealtimeEvent(iduser, 'notification', {
        notification: savedNotification,
      });
    }

    // Récupérer email/téléphone si un canal externe (Email ou SMS) est activé
    if (prefs.canal_email || prefs.canal_sms) {
      const userRes = await db.query(
        'SELECT email, firstname, phonenumber FROM users WHERE iduser = $1',
        [iduser]
      );
      const user = userRes.rows[0];

      if (user) {
        // 2. Canal E-mail
        if (prefs.canal_email && user.email) {
          try {
            await sendEmail({
              to: user.email,
              subject: emailSubject || `MoveTogether — ${titre}`,
              text: `Bonjour ${user.firstname || ''},\n\n${message}\n\nL'équipe MoveTogether`,
              html:
                emailHtml ||
                `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
                   <h3 style="color: #1D63ED;">${titre}</h3>
                   <p>Bonjour <strong>${user.firstname || ''}</strong>,</p>
                   <p>${message}</p>
                   <p style="color: #64748b; font-size: 12px; margin-top: 24px;">
                     Vous recevez cet e-mail selon vos préférences de notification MoveTogether.
                   </p>
                 </div>`,
            });
          } catch (mailErr) {
            console.warn('[NotificationService] Erreur envoi email:', mailErr.message);
          }
        }

        // 3. Canal SMS
        if (prefs.canal_sms && user.phonenumber) {
          try {
            await SmsService.sendNotificationSms({
              phonenumber: user.phonenumber,
              message: `${titre} : ${message}`,
            });
          } catch (smsErr) {
            console.warn('[NotificationService] Erreur envoi SMS:', smsErr.message);
          }
        }
      }
    }

    return savedNotification;
  } catch (err) {
    console.error('[NotificationService] Erreur notifyUser:', err);
    return null;
  }
}

module.exports = {
  registerSseClient,
  unregisterSseClient,
  pushRealtimeEvent,
  getOrCreatePreferences,
  notifyUser,
};
