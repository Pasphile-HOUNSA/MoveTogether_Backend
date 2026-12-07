const db = require('../config/database');
const NotificationService = require('../services/notificationService');

// ============================================================================
// 8.4 : CENTRE DE NOTIFICATIONS
// ============================================================================

/**
 * GET /api/communication/notifications
 * Liste les notifications de l'utilisateur (avec filtre optionnel lu / type) + compteur non lues
 */
async function getNotifications(req, res) {
  const iduser = req.user.iduser;
  const { lu, type } = req.query;

  try {
    const conditions = ['iduser = $1'];
    const params = [iduser];

    if (lu === 'true' || lu === 'false') {
      params.push(lu === 'true');
      conditions.push(`lu = $${params.length}`);
    }
    if (type) {
      params.push(type);
      conditions.push(`type = $${params.length}`);
    }

    const [listRes, countRes] = await Promise.all([
      db.query(
        `SELECT * FROM notification
         WHERE ${conditions.join(' AND ')}
         ORDER BY created_at DESC
         LIMIT 50`,
        params
      ),
      db.query(
        `SELECT COUNT(*)::int AS count FROM notification WHERE iduser = $1 AND lu = false`,
        [iduser]
      ),
    ]);

    return res.json({
      success: true,
      notifications: listRes.rows,
      unreadCount: countRes.rows[0]?.count || 0,
    });
  } catch (err) {
    console.error('Erreur getNotifications:', err);
    return res.status(500).json({ error: 'Erreur lors de la récupération des notifications.' });
  }
}

/**
 * GET /api/communication/unread-counts
 * Renvoie rapidement les compteurs pour la barre de navigation (8.4)
 */
async function getUnreadCounts(req, res) {
  const iduser = req.user.iduser;

  try {
    const [notifRes, msgRes] = await Promise.all([
      db.query(
        'SELECT COUNT(*)::int AS count FROM notification WHERE iduser = $1 AND lu = false',
        [iduser]
      ),
      db.query(
        `SELECT COUNT(*)::int AS count
         FROM messages m
         JOIN conversations c ON m.idconversation = c.idconversation
         WHERE (c.idpassager = $1 OR c.idconducteur = $1)
           AND m.expediteur_id != $1
           AND m.lu = false`,
        [iduser]
      ),
    ]);

    const unreadNotifications = notifRes.rows[0]?.count || 0;
    const unreadMessages = msgRes.rows[0]?.count || 0;

    return res.json({
      success: true,
      unreadNotifications,
      unreadMessages,
      totalUnread: unreadNotifications + unreadMessages,
    });
  } catch (err) {
    console.error('Erreur getUnreadCounts:', err);
    return res.status(500).json({ error: 'Erreur lors du comptage des alertes.' });
  }
}

/**
 * PATCH /api/communication/notifications/:id/read
 * Marque une notification comme lue
 */
async function markNotificationRead(req, res) {
  const iduser = req.user.iduser;
  const idnotification = parseInt(req.params.id, 10);

  try {
    const { rows } = await db.query(
      `UPDATE notification
       SET lu = true, lu_le = COALESCE(lu_le, NOW())
       WHERE idnotification = $1 AND iduser = $2
       RETURNING *`,
      [idnotification, iduser]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Notification introuvable.' });
    }

    return res.json({ success: true, notification: rows[0] });
  } catch (err) {
    console.error('Erreur markNotificationRead:', err);
    return res.status(500).json({ error: 'Erreur lors de la mise à jour de la notification.' });
  }
}

/**
 * PATCH /api/communication/notifications/read-all
 * Marque toutes les notifications de l'utilisateur comme lues
 */
async function markAllNotificationsRead(req, res) {
  const iduser = req.user.iduser;

  try {
    await db.query(
      `UPDATE notification
       SET lu = true, lu_le = COALESCE(lu_le, NOW())
       WHERE iduser = $1 AND lu = false`,
      [iduser]
    );

    return res.json({ success: true, message: 'Toutes vos notifications ont été marquées comme lues.' });
  } catch (err) {
    console.error('Erreur markAllNotificationsRead:', err);
    return res.status(500).json({ error: 'Erreur lors du marquage des notifications.' });
  }
}

/**
 * DELETE /api/communication/notifications/:id
 */
async function deleteNotification(req, res) {
  const iduser = req.user.iduser;
  const idnotification = parseInt(req.params.id, 10);

  try {
    const { rowCount } = await db.query(
      'DELETE FROM notification WHERE idnotification = $1 AND iduser = $2',
      [idnotification, iduser]
    );

    if (rowCount === 0) {
      return res.status(404).json({ error: 'Notification introuvable.' });
    }

    return res.json({ success: true, message: 'Notification supprimée.' });
  } catch (err) {
    console.error('Erreur deleteNotification:', err);
    return res.status(500).json({ error: 'Erreur lors de la suppression.' });
  }
}

// ============================================================================
// 8.3 : CANAUX ET PRÉFÉRENCES DE NOTIFICATION
// ============================================================================

/**
 * GET /api/communication/preferences
 */
async function getPreferences(req, res) {
  try {
    const prefs = await NotificationService.getOrCreatePreferences(req.user.iduser);
    return res.json({ success: true, preferences: prefs });
  } catch (err) {
    console.error('Erreur getPreferences:', err);
    return res.status(500).json({ error: 'Erreur lors de la récupération des préférences.' });
  }
}

/**
 * PUT /api/communication/preferences
 */
async function updatePreferences(req, res) {
  const iduser = req.user.iduser;
  const allowedFields = [
    'canal_in_app',
    'canal_email',
    'canal_sms',
    'canal_push',
    'notif_reservation',
    'notif_rappel',
    'notif_annulation',
    'notif_message',
    'notif_avis',
    'desabonne_tout',
  ];

  try {
    await NotificationService.getOrCreatePreferences(iduser);

    const setClauses = [];
    const params = [];

    for (const field of allowedFields) {
      if (typeof req.body[field] === 'boolean') {
        params.push(req.body[field]);
        setClauses.push(`${field} = $${params.length}`);
      }
    }

    if (setClauses.length === 0) {
      return res.status(400).json({ error: 'Aucune préférence valide fournie.' });
    }

    params.push(iduser);
    const { rows } = await db.query(
      `UPDATE notification_preferences
       SET ${setClauses.join(', ')}, updated_at = NOW()
       WHERE iduser = $${params.length}
       RETURNING *`,
      params
    );

    return res.json({
      success: true,
      message: 'Préférences de communication mises à jour.',
      preferences: rows[0],
    });
  } catch (err) {
    console.error('Erreur updatePreferences:', err);
    return res.status(500).json({ error: 'Erreur lors de la sauvegarde des préférences.' });
  }
}

/**
 * POST /api/communication/preferences/unsubscribe
 */
async function unsubscribeAll(req, res) {
  try {
    await NotificationService.getOrCreatePreferences(req.user.iduser);
    const { rows } = await db.query(
      `UPDATE notification_preferences
       SET desabonne_tout = true,
           canal_email = false,
           canal_sms = false,
           canal_push = false,
           updated_at = NOW()
       WHERE iduser = $1
       RETURNING *`,
      [req.user.iduser]
    );

    return res.json({
      success: true,
      message: 'Désabonnement effectué avec succès.',
      preferences: rows[0],
    });
  } catch (err) {
    console.error('Erreur unsubscribeAll:', err);
    return res.status(500).json({ error: 'Erreur lors du désabonnement.' });
  }
}

// ============================================================================
// 8.1 : MESSAGERIE INTERNE (CONVERSATIONS & MESSAGES EN TEMPS RÉEL)
// ============================================================================

/**
 * GET /api/communication/conversations
 * Liste toutes les conversations (conducteur <-> passager) de l'utilisateur connecté
 */
async function getConversations(req, res) {
  const iduser = req.user.iduser;

  try {
    const { rows } = await db.query(
      `SELECT c.*,
              t.lieu_depart, t.lieu_arrivee, t.datedepart, t.heuredepart,
              CASE WHEN c.idpassager = $1 THEN cond.iduser ELSE pass.iduser END AS interlocuteur_id,
              CASE WHEN c.idpassager = $1 THEN cond.firstname ELSE pass.firstname END AS interlocuteur_firstname,
              CASE WHEN c.idpassager = $1 THEN cond.lastname ELSE pass.lastname END AS interlocuteur_lastname,
              CASE WHEN c.idpassager = $1 THEN cond."photoIdentite" ELSE pass."photoIdentite" END AS interlocuteur_photo,
              CASE WHEN c.idpassager = $1 THEN 'conducteur' ELSE 'passager' END AS interlocuteur_role,
              (
                SELECT COUNT(*)::int FROM messages m
                WHERE m.idconversation = c.idconversation
                  AND m.expediteur_id != $1
                  AND m.lu = false
              ) AS unread_count
       FROM conversations c
       JOIN trajet t ON c.idtrajet = t.idtrajet
       JOIN users pass ON c.idpassager = pass.iduser
       JOIN users cond ON c.idconducteur = cond.iduser
       WHERE c.idpassager = $1 OR c.idconducteur = $1
       ORDER BY COALESCE(c.dernier_message_at, c.created_at) DESC`,
      [iduser]
    );

    return res.json({ success: true, conversations: rows });
  } catch (err) {
    console.error('Erreur getConversations:', err);
    return res.status(500).json({ error: 'Erreur lors du chargement des conversations.' });
  }
}

/**
 * POST /api/communication/conversations
 * Ouvre ou crée une conversation liée à un trajet entre le passager et le conducteur
 */
async function openOrCreateConversation(req, res) {
  const currentUserId = Number(req.user.iduser);
  const idtrajet = parseInt(req.body.idtrajet, 10);
  const requestedPassagerId = req.body.idpassager ? parseInt(req.body.idpassager, 10) : null;

  if (!idtrajet) {
    return res.status(400).json({ error: 'Identifiant du trajet requis.' });
  }

  try {
    const trajetRes = await db.query(
      `SELECT t.idtrajet, t.lieu_depart, t.lieu_arrivee, t.datedepart, t.heuredepart,
              c.iduser AS driver_id
       FROM trajet t
       JOIN car c ON t.idcar = c.idcar
       WHERE t.idtrajet = $1 AND t.deleted_at IS NULL`,
      [idtrajet]
    );

    if (trajetRes.rows.length === 0) {
      return res.status(404).json({ error: 'Trajet introuvable.' });
    }

    const driverId = Number(trajetRes.rows[0].driver_id);
    const idconducteur = driverId;
    const idpassager = currentUserId === driverId ? requestedPassagerId : currentUserId;

    if (!idpassager || idpassager === idconducteur) {
      return res.status(400).json({ error: 'Impossible d’ouvrir une conversation avec vous-même.' });
    }

    const { rows } = await db.query(
      `INSERT INTO conversations (idtrajet, idpassager, idconducteur)
       VALUES ($1, $2, $3)
       ON CONFLICT (idtrajet, idpassager, idconducteur)
       DO UPDATE SET updated_at = NOW()
       RETURNING *`,
      [idtrajet, idpassager, idconducteur]
    );

    return res.status(201).json({ success: true, conversation: rows[0] });
  } catch (err) {
    console.error('Erreur openOrCreateConversation:', err);
    return res.status(500).json({ error: 'Erreur lors de la création de la conversation.' });
  }
}

/**
 * GET /api/communication/conversations/:id/messages
 * Récupère les messages d'une conversation et marque les messages reçus comme lus
 */
async function getMessages(req, res) {
  const iduser = Number(req.user.iduser);
  const idconversation = parseInt(req.params.id, 10);

  try {
    const convRes = await db.query(
      'SELECT * FROM conversations WHERE idconversation = $1',
      [idconversation]
    );

    if (convRes.rows.length === 0) {
      return res.status(404).json({ error: 'Conversation introuvable.' });
    }

    const conv = convRes.rows[0];
    if (Number(conv.idpassager) !== iduser && Number(conv.idconducteur) !== iduser) {
      return res.status(403).json({ error: 'Accès non autorisé à cette conversation.' });
    }

    // Marquer les messages reçus comme lus
    await db.query(
      `UPDATE messages
       SET lu = true, lu_le = COALESCE(lu_le, NOW())
       WHERE idconversation = $1 AND expediteur_id != $2 AND lu = false`,
      [idconversation, iduser]
    );

    const msgRes = await db.query(
      `SELECT m.*, u.firstname AS expediteur_firstname, u.lastname AS expediteur_lastname
       FROM messages m
       JOIN users u ON m.expediteur_id = u.iduser
       WHERE m.idconversation = $1
       ORDER BY m.created_at ASC`,
      [idconversation]
    );

    return res.json({ success: true, messages: msgRes.rows });
  } catch (err) {
    console.error('Erreur getMessages:', err);
    return res.status(500).json({ error: 'Erreur lors du chargement des messages.' });
  }
}

/**
 * POST /api/communication/conversations/:id/messages
 * Envoie un message et pousse la mise à jour en temps réel (SSE) + notification
 */
async function sendMessage(req, res) {
  const iduser = Number(req.user.iduser);
  const idconversation = parseInt(req.params.id, 10);
  const contenu = String(req.body.contenu || '').trim();
  const pieceJointe = req.body.piece_jointe || null;

  if (!contenu) {
    return res.status(400).json({ error: 'Le message ne peut pas être vide.' });
  }

  try {
    const convRes = await db.query(
      `SELECT c.*, t.lieu_depart, t.lieu_arrivee
       FROM conversations c
       JOIN trajet t ON c.idtrajet = t.idtrajet
       WHERE c.idconversation = $1`,
      [idconversation]
    );

    if (convRes.rows.length === 0) {
      return res.status(404).json({ error: 'Conversation introuvable.' });
    }

    const conv = convRes.rows[0];
    if (Number(conv.idpassager) !== iduser && Number(conv.idconducteur) !== iduser) {
      return res.status(403).json({ error: 'Accès non autorisé à cette conversation.' });
    }

    const insertRes = await db.query(
      `INSERT INTO messages (idconversation, expediteur_id, contenu, piece_jointe)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [idconversation, iduser, contenu, pieceJointe]
    );

    const newMessage = insertRes.rows[0];

    await db.query(
      `UPDATE conversations
       SET dernier_message = $1, dernier_message_at = NOW(), updated_at = NOW()
       WHERE idconversation = $2`,
      [contenu.slice(0, 200), idconversation]
    );

    const recipientId =
      Number(conv.idpassager) === iduser ? Number(conv.idconducteur) : Number(conv.idpassager);

    // Pousser le message en temps réel au destinataire
    NotificationService.pushRealtimeEvent(recipientId, 'new_message', {
      idconversation,
      message: newMessage,
    });

    // Créer une notification si les préférences du destinataire l'autorisent
    await NotificationService.notifyUser({
      iduser: recipientId,
      type: 'message',
      titre: 'Nouveau message',
      message: `Message concernant le trajet ${conv.lieu_depart} → ${conv.lieu_arrivee} : "${contenu.slice(0, 80)}${contenu.length > 80 ? '…' : ''}"`,
      lien: `/messages?conversation=${idconversation}`,
      idtrajet: conv.idtrajet,
    });

    return res.status(201).json({ success: true, message: newMessage });
  } catch (err) {
    console.error('Erreur sendMessage:', err);
    return res.status(500).json({ error: "Erreur lors de l'envoi du message." });
  }
}

// ============================================================================
// TEMPS RÉEL : FLUX SERVER-SENT EVENTS (SSE)
// ============================================================================

/**
 * GET /api/communication/stream?token=<JWT>
 */
function streamEvents(req, res) {
  const iduser = req.user.iduser;

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, iduser })}\n\n`);
  NotificationService.registerSseClient(iduser, res);

  const heartbeat = setInterval(() => {
    try {
      res.write(': heartbeat\n\n');
    } catch {
      clearInterval(heartbeat);
    }
  }, 25000);

  req.on('close', () => {
    clearInterval(heartbeat);
    NotificationService.unregisterSseClient(iduser, res);
  });
}

module.exports = {
  getNotifications,
  getUnreadCounts,
  markNotificationRead,
  markAllNotificationsRead,
  deleteNotification,
  getPreferences,
  updatePreferences,
  unsubscribeAll,
  getConversations,
  openOrCreateConversation,
  getMessages,
  sendMessage,
  streamEvents,
};
