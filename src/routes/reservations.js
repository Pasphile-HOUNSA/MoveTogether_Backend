const express = require('express');
const { authenticateToken, requireCompleteProfile } = require('../middleware/auth');
const reservationController = require('../controllers/reservationController');

const router = express.Router();

// Toutes les routes de réservation exigent un utilisateur connecté
router.use(authenticateToken);

// 6.4 Historiques
router.get('/me', reservationController.getMyReservations);
router.get('/driver', reservationController.getDriverReservations);

// 6.1 & 6.2 Réserver (exige un profil utilisateur complet)
router.post('/', requireCompleteProfile, reservationController.createReservation);

// 6.3 Modifier le nombre de places
router.patch('/:id', reservationController.updateReservationPlaces);

// 6.5 Accepter ou refuser (conducteur)
router.patch('/:id/status', reservationController.reviewReservation);

// 6.3 & 6.7 Annuler
router.post('/:id/cancel', reservationController.cancelReservation);

// 6.6 Valider le code d'embarquement à la montée
router.post('/:id/verify-boarding', reservationController.verifyBoardingCode);

module.exports = router;