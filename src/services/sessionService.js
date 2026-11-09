const db = require('../config/database');

/**
 * Service de gestion des sessions utilisateurs (table 'user_sessions')
 */
class SessionService {
  /**
   * Enregistre une nouvelle session utilisateur active
   */
  static async createSession({ iduser, token, userAgent = 'Inconnu', ipAddress = '127.0.0.1', expiresInDays = 7 }) {
    const expiresAt = new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000);
    const cleanIp = (ipAddress || '').toString().slice(0, 45);

    const result = await db.query(
      `INSERT INTO user_sessions (iduser, refresh_token, user_agent, ip_address, is_revoked, expires_at)
       VALUES ($1, $2, $3, $4, false, $5)
       ON CONFLICT (refresh_token) DO UPDATE SET is_revoked = false, expires_at = $5
       RETURNING *`,
      [iduser, token, userAgent, cleanIp, expiresAt]
    );

    return result.rows[0];
  }

  /**
   * Vérifie si une session est active et non expirée
   */
  static async isSessionActive(token) {
    const result = await db.query(
      `SELECT * FROM user_sessions 
       WHERE refresh_token = $1 AND is_revoked = false AND expires_at > now()`,
      [token]
    );
    return result.rows[0] || null;
  }

  /**
   * Récupère toutes les sessions actives d'un utilisateur
   */
  static async getUserActiveSessions(iduser, currentToken) {
    const result = await db.query(
      `SELECT idsession, user_agent, ip_address, created_at, expires_at, is_revoked,
              (refresh_token = $1) AS is_current
       FROM user_sessions 
       WHERE iduser = $2 AND is_revoked = false AND expires_at > now()
       ORDER BY created_at DESC`,
      [currentToken, iduser]
    );
    return result.rows;
  }

  /**
   * Révoque une session spécifique (déconnexion de l'appareil courant)
   */
  static async revokeSession(token) {
    await db.query(
      'UPDATE user_sessions SET is_revoked = true WHERE refresh_token = $1',
      [token]
    );
    return true;
  }

  /**
   * Révoque toutes les autres sessions d'un utilisateur (sauf l'appareil courant)
   */
  static async revokeOtherSessions(iduser, currentToken) {
    await db.query(
      `UPDATE user_sessions 
       SET is_revoked = true 
       WHERE iduser = $1 AND refresh_token != $2`,
      [iduser, currentToken]
    );
    return true;
  }
}

module.exports = SessionService;
