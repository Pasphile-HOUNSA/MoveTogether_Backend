const express = require('express');
const { authenticateToken } = require('../middleware/auth');
const loyaltyController = require('../controllers/loyaltyController');

const router = express.Router();

function requireAdmin(req, res, next) {
  const role = (req.user?.role || '').toLowerCase();
  if (role !== 'admin' && role !== 'administrateur') {
    return res.status(403).json({ error: 'Accès réservé aux administrateurs.' });
  }
  next();
}

router.use(authenticateToken);

// 14.1 Favoris
router.get('/favorites', loyaltyController.getFavorites);
router.post('/favorites/toggle', loyaltyController.toggleFavorite);

// 14.2 Parrainage
router.get('/referral', loyaltyController.getReferralSummary);
router.post('/referral/apply', loyaltyController.applyReferral);

// 14.3 Codes promo
router.post('/promo/validate', loyaltyController.validatePromo);
router.get('/promo', requireAdmin, loyaltyController.listPromoCodes);
router.post('/promo', requireAdmin, loyaltyController.createPromoCode);
router.patch('/promo/:id/toggle', requireAdmin, loyaltyController.togglePromoStatus);

// 14.4 Fidélité
router.get('/me', loyaltyController.getLoyaltySummary);

module.exports = router;