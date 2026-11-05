const express = require('express');
const authController = require('../controllers/authController');
const { authenticateToken } = require('../middleware/auth');

const router = express.Router();

// 1. Demande de lien magique (connexion / inscription)
router.post('/magic-link', authController.requestMagicLink);

// 2. Vérification du token du lien magique
router.get('/verify-magic-link', authController.verifyMagicLink);

// 3. Consultation du profil connecté avec vérification de complétude et rôle
router.get('/me', authenticateToken, authController.getCurrentUser);

// 4. Mise à jour du profil utilisateur (avec chiffrement des données d'identité)
router.put('/profile', authController.updateProfile);

// 5. Devenir conducteur : validation des documents + véhicule et attribution du rôle Conducteur
router.post('/become-driver', authenticateToken, authController.becomeDriver);

// 6. Déconnexion (révoque la session actuelle)
router.post('/logout', authenticateToken, authController.logout);

// 7. Consultation des sessions actives
router.get('/sessions', authenticateToken, authController.getSessions);

// 8. Révocation de toutes les autres sessions (déconnexion à distance)
router.post('/logout-all', authenticateToken, authController.logoutAll);

module.exports = router;
