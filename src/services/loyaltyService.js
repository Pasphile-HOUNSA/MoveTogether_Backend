const crypto = require('crypto');
const db = require('../config/database');
const NotificationService = require('./notificationService');

const LEVELS = [
  { name: 'Bronze', minPoints: 0, perk: 'Accès standard & cumul de points' },
  { name: 'Argent', minPoints: 200, perk: 'Priorité sur les trajets populaires' },
  { name: 'Or', minPoints: 500, perk: '-5 % sur les frais de réservation' },
  { name: 'Platine', minPoints: 1000, perk: 'Support prioritaire & avantages VIP' },
];

function computeLevel(totalPoints) {
  const pts = Math.max(0, Number(totalPoints) || 0);
  let current = LEVELS[0];
  let next = null;

  for (let i = 0; i < LEVELS.length; i++) {
    if (pts >= LEVELS[i].minPoints) {
      current = LEVELS[i];
      next = LEVELS[i + 1] || null;
    }
  }

  const progressPercent = next
    ? Math.min(100, Math.round(((pts - current.minPoints) / (next.minPoints - current.minPoints)) * 100))
    : 100;

  return {
    level: current.name,
    perk: current.perk,
    nextLevel: next ? next.name : null,
    pointsToNext: next ? Math.max(0, next.minPoints - pts) : 0,
    progressPercent,
  };
}

function computeBadges({ totalPoints, completedRides, validatedReferrals }) {
  return [
    {
      id: 'first_ride',
      label: 'Premier Départ',
      description: 'Effectuer au moins 1 trajet confirmé',
      unlocked: completedRides >= 1,
    },
    {
      id: 'regular_traveler',
      label: 'Voyageur Régulier',
      description: 'Effectuer 5 trajets ou plus',
      unlocked: completedRides >= 5,
    },
    {
      id: 'ambassador',
      label: 'Ambassadeur',
      description: 'Parrainer au moins 1 ami validé',
      unlocked: validatedReferrals >= 1,
    },
    {
      id: 'gold_member',
      label: 'Membre Or',
      description: 'Atteindre 500 points de fidélité',
      unlocked: totalPoints >= 500,
    },
  ];
}

/**
 * Génère (si absent) le code de parrainage personnel de l'utilisateur
 */
async function ensureUserReferralCode(iduser) {
  const existing = await db.query(
    'SELECT referral_code FROM users WHERE iduser = $1',
    [iduser]
  );
  if (existing.rows[0]?.referral_code) {
    return existing.rows[0].referral_code;
  }

  for (let i = 0; i < 5; i++) {
    const code = 'MT-' + crypto.randomBytes(3).toString('hex').toUpperCase();
    try {
      const updated = await db.query(
        `UPDATE users SET referral_code = $1, updated_at = NOW()
         WHERE iduser = $2 AND referral_code IS NULL
         RETURNING referral_code`,
        [code, iduser]
      );
      if (updated.rows[0]?.referral_code) {
        return updated.rows[0].referral_code;
      }
    } catch {
      // Collision rare : on retente
    }
  }
  return null;
}

/**
 * Enregistre un parrainage (en attente de la 1ère course du filleul)
 */
async function applyReferralCode(referredUserId, rawCode) {
  const code = String(rawCode || '').trim().toUpperCase();
  if (!code) return { success: false, error: 'Code de parrainage requis.' };

  const already = await db.query(
    'SELECT idreferral FROM referrals WHERE referred_id = $1',
    [referredUserId]
  );
  if (already.rows.length > 0) {
    return { success: false, error: 'Vous avez déjà utilisé un code de parrainage.' };
  }

  const referrerRes = await db.query(
    'SELECT iduser, firstname FROM users WHERE UPPER(referral_code) = $1',
    [code]
  );
  if (referrerRes.rows.length === 0) {
    return { success: false, error: 'Code de parrainage introuvable.' };
  }

  const referrerId = Number(referrerRes.rows[0].iduser);
  if (referrerId === Number(referredUserId)) {
    return { success: false, error: 'Vous ne pouvez pas utiliser votre propre code.' };
  }

  await db.query(
    'UPDATE users SET referred_by = $1, updated_at = NOW() WHERE iduser = $2',
    [referrerId, referredUserId]
  );

  const inserted = await db.query(
    `INSERT INTO referrals (referrer_id, referred_id, code_used, statut, reward_points)
     VALUES ($1, $2, $3, 'en_attente', 100)
     RETURNING *`,
    [referrerId, referredUserId, code]
  );

  return { success: true, referral: inserted.rows[0] };
}

/**
 * Ajoute des points de fidélité
 */
async function awardPoints({ iduser, points, actionType, description, idres = null, dbClient = null }) {
  if (!iduser || !points) return null;
  const runner = dbClient || db;
  const { rows } = await runner.query(
    `INSERT INTO loyalty_transactions (iduser, points, action_type, description, idres)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING *`,
    [iduser, points, actionType, description, idres]
  );
  return rows[0];
}

/**
 * Valide le parrainage en attente lors du 1er trajet confirmé/terminé du filleul
 */
async function completeReferralIfEligible(referredUserId, idres = null) {
  const refRes = await db.query(
    `SELECT * FROM referrals WHERE referred_id = $1 AND statut = 'en_attente' LIMIT 1`,
    [referredUserId]
  );
  if (refRes.rows.length === 0) return null;

  const referral = refRes.rows[0];
  await db.query(
    `UPDATE referrals SET statut = 'valide', validated_at = NOW() WHERE idreferral = $1`,
    [referral.idreferral]
  );

  await awardPoints({
    iduser: referral.referrer_id,
    points: referral.reward_points || 100,
    actionType: 'parrainage_parrain',
    description: `Bonus parrainage validé (code ${referral.code_used})`,
    idres,
  });

  await awardPoints({
    iduser: referredUserId,
    points: 50,
    actionType: 'parrainage_filleul',
    description: `Bonus de bienvenue parrainage (${referral.code_used})`,
    idres,
  });

  NotificationService.notifyUser({
    iduser: referral.referrer_id,
    type: 'systeme',
    titre: 'Parrainage validé !',
    message: `Votre filleul vient d'effectuer sa première réservation. Vous avez reçu +${referral.reward_points || 100} points de fidélité !`,
    lien: '/fidelite',
  });

  return referral;
}

/**
 * Vérifie et calcule la réduction d'un code promo (14.3)
 */
async function validateAndComputePromo({ code, iduser, amount, dbClient = null, lock = false }) {
  const runner = dbClient || db;
  const cleanCode = String(code || '').trim().toUpperCase();
  if (!cleanCode) return { valid: false, error: 'Code promo vide.' };

  const lockSql = lock ? 'FOR UPDATE' : '';
  const promoRes = await runner.query(
    `SELECT * FROM promo_codes WHERE UPPER(code) = $1 ${lockSql}`,
    [cleanCode]
  );

  if (promoRes.rows.length === 0) {
    return { valid: false, error: 'Code promo introuvable.' };
  }

  const promo = promoRes.rows[0];
  const now = new Date();

  if (!promo.is_active) {
    return { valid: false, error: "Ce code promo n'est plus actif." };
  }
  if (promo.starts_at && new Date(promo.starts_at) > now) {
    return { valid: false, error: "Ce code promo n'est pas encore actif." };
  }
  if (promo.expires_at && new Date(promo.expires_at) < now) {
    return { valid: false, error: 'Ce code promo est expiré.' };
  }
  if (promo.max_uses !== null && promo.uses_count >= promo.max_uses) {
    return { valid: false, error: "Ce code promo a atteint sa limite d'utilisations." };
  }
  if (Number(amount) < Number(promo.min_amount || 0)) {
    return {
      valid: false,
      error: `Montant minimum requis : ${Number(promo.min_amount).toLocaleString('fr-FR')} FCFA.`,
    };
  }

  if (promo.single_use_per_user) {
    const usedRes = await runner.query(
      'SELECT 1 FROM promo_usages WHERE idpromo = $1 AND iduser = $2 LIMIT 1',
      [promo.idpromo, iduser]
    );
    if (usedRes.rows.length > 0) {
      return { valid: false, error: 'Vous avez déjà utilisé ce code promo.' };
    }
  }

  const original = Number(amount);
  let discount =
    promo.discount_type === 'percent'
      ? Math.round((original * Number(promo.discount_value)) / 100)
      : Math.round(Number(promo.discount_value));

  discount = Math.min(original, Math.max(0, discount));

  return {
    valid: true,
    promo,
    originalAmount: original,
    discountAmount: discount,
    finalAmount: original - discount,
  };
}

module.exports = {
  LEVELS,
  computeLevel,
  computeBadges,
  ensureUserReferralCode,
  applyReferralCode,
  awardPoints,
  completeReferralIfEligible,
  validateAndComputePromo,
};