const express = require('express');
const { authenticateToken } = require('../middleware/auth');
const communicationController = require('../controllers/communicationController');

const router = express.Router();

// Toutes les routes de communication requièrent un utilisateur authentifié
router.use(authenticateToken);

// Temps réel (SSE)
router.get('/stream', communicationController.streamEvents);

// Compteurs non lus pour les badges de navigation (8.4)
router.get('/unread-counts', communicationController.getUnreadCounts);

// 8.4 Centre de notifications
router.get('/notifications', communicationController.getNotifications);
router.patch('/notifications/read-all', communicationController.markAllNotificationsRead);
router.patch('/notifications/:id/read', communicationController.markNotificationRead);
router.delete('/notifications/:id', communicationController.deleteNotification);

// 8.3 Canaux & préférences
router.get('/preferences', communicationController.getPreferences);
router.put('/preferences', communicationController.updatePreferences);
router.post('/preferences/unsubscribe', communicationController.unsubscribeAll);

// 8.1 Messagerie interne
router.get('/conversations', communicationController.getConversations);
router.post('/conversations', communicationController.openOrCreateConversation);
router.get('/conversations/:id/messages', communicationController.getMessages);
router.post('/conversations/:id/messages', communicationController.sendMessage);

module.exports = router;
