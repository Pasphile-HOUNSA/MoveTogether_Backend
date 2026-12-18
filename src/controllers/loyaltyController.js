const db = require('../config/database');
const LoyaltyService = require('../services/loyaltyService');

// ─── 14.1 FAVORIS ────────────────────────────────────────────────────────────

async function getFavorites(req, res) {
  const iduser = req.user.iduser;

  try {
    const [trajetsRes, driversRes] = await Promise.all([
      db.query(
        `SELECT f.idfavorite, f.target_type, f.created_at,
                t.idtrajet, t.idcar, t.datedepart, t.heuredepart, t.price,
                t.placesdispo, t.statut, t.lieu_depart, t.lieu_arrivee, t.mode_validation,
                u.firstname AS driver_firstname, u.lastname AS driver_lastname
         FROM favorites f
         JOIN trajet t ON f.target_trajet_id = t.idtrajet
         JOIN car c ON t.idcar = c.idcar
         JOIN users u ON c.iduser = u.iduser
         WHERE f.iduser = $1 AND f.target_type = 'trajet' AND t.deleted_at IS NULL
         ORDER BY f.created_at DESC`,
        [iduser]
      ),
      db.query(
        `SELECT f.idfavorite, f.target_type, f.created_at,
                u.iduser AS driver_id, u.firstname, u.lastname, u."photoIdentite"
         FROM favorites f
         JOIN users u ON f.target_driver_id = u.iduser
         WHERE f.iduser = $1 AND f.target_type = 'driver'
         ORDER BY f.created_at DESC`,
        [iduser]
      ),
    ]);

    return res.json({
      success: true,
      trajets: trajetsRes.rows,
      drivers: driversRes.rows,
    });
  } catch (err) {
    console.error('Erreur getFavorites:', err);
    return res.status(500).json({ error: 'Erreur lors du chargement des favoris.' });
  }
}

async function toggleFavorite(req, res) {
  const iduser = req.user.iduser;
  const { targetType, targetId } = req.body;
  const id = parseInt(targetId, 10);

  if (!['trajet', 'driver'].includes(targetType) || !id) {
    return res.status(400).json({ error: 'Paramètres favori invalides.' });
  }

  try {
    const col = targetType === 'trajet' ? 'target_trajet_id' : 'target_driver_id';
    const existing = await db.query(
      `SELECT idfavorite FROM favorites WHERE iduser = $1 AND ${col} = $2`,
      [iduser, id]
    );

    if (existing.rows.length > 0) {
      await db.query('DELETE FROM favorites WHERE idfavorite = $1', [existing.rows[0].idfavorite]);
      return res.json({ success: true, favorited: false, message: 'Retiré des favoris.' });
    }

    const inserted = await db.query(
      `INSERT INTO favorites (iduser, target_type, ${col}) VALUES ($1, $2, $3) RETURNING *`,
      [iduser, targetType, id]
    );

    return res.status(201).json({
      success: true,
      favorited: true,
      favorite: inserted.rows[0],
      message: 'Ajouté aux favoris !',
    });
  } catch (err) {
    console.error('Erreur toggleFavorite:', err);
    return res.status(500).json({ error: 'Erreur lors de la mise à jour du favori.' });
  }
}

// ─── 14.2 PARRAINAGE ─────────────────────────────────────────────────────────

async function getReferralSummary(req, res) {
  const iduser = req.user.iduser;

  try {
    const code = await LoyaltyService.ensureUserReferralCode(iduser);

    const [referralsRes, userRes] = await Promise.all([
      db.query(
        `SELECT r.*, u.firstname, u.lastname, u.email
         FROM referrals r
         JOIN users u ON r.referred_id = u.iduser
         WHERE r.referrer_id = $1
         ORDER BY r.created_at DESC`,
        [iduser]
      ),
      db.query('SELECT referred_by FROM users WHERE iduser = $1', [iduser]),
    ]);

    return res.json({
      success: true,
      referralCode: code,
      alreadyReferred: Boolean(userRes.rows[0]?.referred_by),
      referrals: referralsRes.rows,
    });
  } catch (err) {
    console.error('Erreur getReferralSummary:', err);
    return res.status(500).json({ error: 'Erreur lors du chargement du parrainage.' });
  }
}

async function applyReferral(req, res) {
  try {
    const result = await LoyaltyService.applyReferralCode(req.user.iduser, req.body.code);
    if (!result.success) {
      return res.status(400).json({ error: result.error });
    }
    return res.json({
      success: true,
      message: 'Code de parrainage appliqué ! Vos bonus seront crédités après le 1er trajet.',
      referral: result.referral,
    });
  } catch (err) {
    console.error('Erreur applyReferral:', err);
    return res.status(500).json({ error: "Impossible d'appliquer le code de parrainage." });
  }
}

// ─── 14.3 CODES PROMO ────────────────────────────────────────────────────────

async function validatePromo(req, res) {
  const { code, amount } = req.body;
  try {
    const check = await LoyaltyService.validateAndComputePromo({
      code,
      iduser: req.user.iduser,
      amount: Number(amount) || 0,
    });

    if (!check.valid) {
      return res.status(400).json({ error: check.error });
    }

    return res.json({
      success: true,
      code: check.promo.code,
      discountType: check.promo.discount_type,
      discountValue: Number(check.promo.discount_value),
      originalAmount: check.originalAmount,
      discountAmount: check.discountAmount,
      finalAmount: check.finalAmount,
    });
  } catch (err) {
    console.error('Erreur validatePromo:', err);
    return res.status(500).json({ error: 'Erreur lors de la validation du code promo.' });
  }
}

async function listPromoCodes(req, res) {
  try {
    const { rows } = await db.query('SELECT * FROM promo_codes ORDER BY created_at DESC');
    return res.json({ success: true, promoCodes: rows });
  } catch (err) {
    console.error('Erreur listPromoCodes:', err);
    return res.status(500).json({ error: 'Erreur chargement codes promo.' });
  }
}

async function createPromoCode(req, res) {
  const {
    code,
    description,
    discount_type,
    discount_value,
    min_amount,
    max_uses,
    single_use_per_user,
    starts_at,
    expires_at,
  } = req.body;

  const cleanCode = String(code || '').trim().toUpperCase();
  if (!cleanCode || !['percent', 'fixed'].includes(discount_type) || Number(discount_value) <= 0) {
    return res.status(400).json({ error: 'Données du code promo invalides.' });
  }

  try {
    const { rows } = await db.query(
      `INSERT INTO promo_codes
        (code, description, discount_type, discount_value, min_amount, max_uses, single_use_per_user, starts_at, expires_at, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       RETURNING *`,
      [
        cleanCode,
        description || null,
        discount_type,
        Number(discount_value),
        Number(min_amount) || 0,
        max_uses ? parseInt(max_uses, 10) : null,
        single_use_per_user !== false,
        starts_at || null,
        expires_at || null,
        req.user.iduser,
      ]
    );
    return res.status(201).json({ success: true, promoCode: rows[0] });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'Ce code promo existe déjà.' });
    }
    console.error('Erreur createPromoCode:', err);
    return res.status(500).json({ error: 'Erreur lors de la création du code promo.' });
  }
}

async function togglePromoStatus(req, res) {
  const idpromo = parseInt(req.params.id, 10);
  try {
    const { rows } = await db.query(
      `UPDATE promo_codes
       SET is_active = NOT is_active, updated_at = NOW()
       WHERE idpromo = $1
       RETURNING *`,
      [idpromo]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Code promo introuvable.' });
    return res.json({ success: true, promoCode: rows[0] });
  } catch (err) {
    console.error('Erreur togglePromoStatus:', err);
    return res.status(500).json({ error: 'Erreur mise à jour code promo.' });
  }
}

// ─── 14.4 PROGRAMME DE FIDÉLITÉ ──────────────────────────────────────────────

async function getLoyaltySummary(req, res) {
  const iduser = req.user.iduser;

  try {
    const [sumRes, histRes, ridesRes, refRes] = await Promise.all([
      db.query('SELECT COALESCE(SUM(points), 0)::int AS total FROM loyalty_transactions WHERE iduser = $1', [iduser]),
      db.query('SELECT * FROM loyalty_transactions WHERE iduser = $1 ORDER BY created_at DESC LIMIT 50', [iduser]),
      db.query("SELECT COUNT(*)::int AS count FROM reservation WHERE iduser = $1 AND statut IN ('confirmée', 'terminée') AND deleted_at IS NULL", [iduser]),
      db.query("SELECT COUNT(*)::int AS count FROM referrals WHERE referrer_id = $1 AND statut = 'valide'", [iduser]),
    ]);

    const totalPoints = sumRes.rows[0]?.total || 0;
    const levelInfo = LoyaltyService.computeLevel(totalPoints);
    const badges = LoyaltyService.computeBadges({
      totalPoints,
      completedRides: ridesRes.rows[0]?.count || 0,
      validatedReferrals: refRes.rows[0]?.count || 0,
    });

    return res.json({
      success: true,
      totalPoints,
      ...levelInfo,
      badges,
      history: histRes.rows,
    });
  } catch (err) {
    console.error('Erreur getLoyaltySummary:', err);
    return res.status(500).json({ error: 'Erreur chargement programme de fidélité.' });
  }
}

module.exports = {
  getFavorites,
  toggleFavorite,
  getReferralSummary,
  applyReferral,
  validatePromo,
  listPromoCodes,
  createPromoCode,
  togglePromoStatus,
  getLoyaltySummary,
};