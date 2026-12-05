const jwt = require('jsonwebtoken');
const db = require('../config/database');
const SessionService = require('../services/sessionService');

const JWT_SECRET = process.env.JWT_SECRET || 'super_secret_key_movetogether';

// Champs obligatoires de la table users
const REQUIRED_USER_FIELDS = [
  'firstname',
  'lastname',
  'sex',
  'birthday',
  'phonenumber',
  'address',
  'numpiece',
];

/**
 * Retourne la liste des champs obligatoires manquants pour un utilisateur
 */
function getMissingProfileFields(user) {
  if (!user) return REQUIRED_USER_FIELDS;
  return REQUIRED_USER_FIELDS.filter((field) => {
    const val = user[field];
    return (
      val === null ||
      val === undefined ||
      val.toString().trim() === '' ||
      (field === 'birthday' && val.toString().trim().startsWith('2000-01-01'))
    );
  });
}

/**
 * Vérifie si le profil utilisateur contient tous les champs obligatoires
 */
function isProfileComplete(user) {
  return getMissingProfileFields(user).length === 0;
}

/**
 * Middleware d'authentification vérifiant à la fois la signature du JWT
 * et l'état actif de la session dans la table 'user_sessions'.
 */
async function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  // Accepter le token via en-tête Authorization OU via query parameter ?token=
  // (nécessaire pour les requêtes <img src> qui ne peuvent pas envoyer d'en-tête)
  const token = (authHeader && authHeader.startsWith('Bearer ') && authHeader.split(' ')[1])
    || req.query.token
    || null;

  if (!token) {
    return res.status(401).json({ error: 'Accès non autorisé : jeton manquant.' });
  }

  try {
    // 1. Vérification de la signature cryptographique du JWT
    const decoded = jwt.verify(token, JWT_SECRET);

    // 2. Vérification de la validité de la session en base de données
    const activeSession = await SessionService.isSessionActive(token);
    if (!activeSession) {
      return res.status(401).json({ error: 'Session révoquée ou expirée. Veuillez vous reconnecter.' });
    }

    req.user = decoded;
    req.session = activeSession;
    req.token = token;
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Jeton invalide ou expiré.' });
  }
}

/**
 * Middleware de contrôle strict sur les éléments de la table users.
 * Bloque l'action tant que l'utilisateur n'a pas complété toutes ses informations obligatoires.
 */
async function requireCompleteProfile(req, res, next) {
  const iduser = req.user?.iduser;

  if (!iduser) {
    return res.status(401).json({ error: 'Utilisateur non identifié.' });
  }

  try {
    const result = await db.query('SELECT * FROM users WHERE iduser = $1', [iduser]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Utilisateur introuvable.' });
    }

    const user = result.rows[0];

    const missingFields = getMissingProfileFields(user);

    if (missingFields.length > 0) {
      return res.status(403).json({
        error: 'Votre profil utilisateur est incomplet. Veuillez renseigner toutes vos informations obligatoires pour continuer.',
        code: 'PROFILE_INCOMPLETE',
        missingFields,
        redirectTo: '/onboarding',
      });
    }

    req.currentUserProfile = user;
    next();
  } catch (err) {
    console.error('Erreur vérification profil incomplet:', err);
    return res.status(500).json({ error: 'Erreur lors de la vérification de votre profil.' });
  }
}

/**
 * Middleware d'authentification optionnelle (extrait le token s'il est présent sans bloquer)
 */
async function optionalAuth(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token =
    (authHeader && authHeader.startsWith('Bearer ') && authHeader.split(' ')[1]) ||
    req.query.token ||
    req.body?.token ||
    null;

  if (token) {
    req.token = token;
    try {
      const decoded = jwt.verify(token, JWT_SECRET);
      req.user = decoded;
    } catch {}
  }
  next();
}

module.exports = {
  authenticateToken,
  requireCompleteProfile,
  optionalAuth,
  REQUIRED_USER_FIELDS,
  getMissingProfileFields,
  isProfileComplete,
};
