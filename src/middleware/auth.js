const jwt = require('jsonwebtoken');
const SessionService = require('../services/sessionService');

const JWT_SECRET = process.env.JWT_SECRET || 'super_secret_key_movetogether';

/**
 * Middleware d'authentification vérifiant à la fois la signature du JWT
 * et l'état actif de la session dans la table 'user_sessions'.
 */
async function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.startsWith('Bearer ') && authHeader.split(' ')[1];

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
    return res.status(403).json({ error: 'Jeton invalide ou expiré.' });
  }
}

module.exports = { authenticateToken };
