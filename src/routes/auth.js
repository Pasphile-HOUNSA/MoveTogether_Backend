const express = require('express');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const db = require('../config/database');
const { sendMagicLinkEmail } = require('../services/mailer');

const router = express.Router();
const JWT_SECRET = process.env.JWT_SECRET || 'super_secret_key_movetogether';
const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:5173';

// 1. Demande de lien magique (POST /api/auth/magic-link)
router.post('/magic-link', async (req, res) => {
  const { email } = req.body;

  if (!email || !email.includes('@')) {
    return res.status(400).json({ error: 'Adresse e-mail invalide' });
  }

  try {
    // A. Générer un jeton cryptographique aléatoire
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes

    // B. Sauvegarder le token en base de données
    await db.query(
      'INSERT INTO magic_tokens (email, token, expires_at) VALUES ($1, $2, $3)',
      [email.toLowerCase(), token, expiresAt]
    );

    // C. Construire l'URL qui redirigera vers le frontend
    const magicLink = `${FRONTEND_URL}/auth/verify?token=${token}`;

    // D. Envoyer l'email
    await sendMagicLinkEmail(email, magicLink);

    res.json({ message: 'Un lien de connexion vous a été envoyé par e-mail.' });
  } catch (err) {
    console.error('Erreur magic-link:', err);
    res.status(500).json({ error: 'Erreur lors de l’envoi de l’e-mail' });
  }
});

// 2. Vérification du token (GET /api/auth/verify-magic-link)
router.get('/verify-magic-link', async (req, res) => {
  const { token } = req.query;

  if (!token) {
    return res.status(400).json({ error: 'Token manquant' });
  }

  try {
    // A. Rechercher le token en BDD
    const tokenResult = await db.query(
      `SELECT * FROM magic_tokens 
       WHERE token = $1 AND used = false AND expires_at > now()`,
      [token]
    );

    if (tokenResult.rows.length === 0) {
      return res.status(400).json({ error: 'Le lien est invalide ou a expiré.' });
    }

    const { email } = tokenResult.rows[0];

    // B. Marquer le token comme utilisé (usage unique)
    await db.query('UPDATE magic_tokens SET used = true WHERE token = $1', [token]);

    // C. Chercher l'utilisateur dans public.users (ou le créer s'il n'existe pas encore)
    let userResult = await db.query('SELECT * FROM users WHERE email = $1', [email]);
    let user;

    if (userResult.rows.length === 0) {
      // Inscription automatique si nouvel utilisateur
      const newUser = await db.query(
        `INSERT INTO users (email, firstname, lastname, sex, birthday, phonenumber, address, registrationdate, lastlogin, isactive)
         VALUES ($1, '', '', 'M', '2000-01-01', '', '', now(), now(), true)
         RETURNING *`,
        [email]
      );
      user = newUser.rows[0];
    } else {
      user = userResult.rows[0];
      await db.query('UPDATE users SET lastlogin = now() WHERE iduser = $1', [user.iduser]);
    }

    // D. Créer le JWT de session
    const sessionToken = jwt.sign(
      { iduser: user.iduser, email: user.email },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    res.json({
      message: 'Connexion réussie',
      token: sessionToken,
      user: {
        iduser: user.iduser,
        email: user.email,
        firstname: user.firstname,
        lastname: user.lastname,
      },
    });
  } catch (err) {
    console.error('Erreur vérification:', err);
    res.status(500).json({ error: 'Erreur serveur lors de la validation' });
  }
});

module.exports = router;