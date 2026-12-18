const LoyaltyService = require('../services/loyaltyService');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const db = require('../config/database');
const { sendMagicLinkEmail } = require('../services/mailer');
const SessionService = require('../services/sessionService');
const EncryptionService = require('../services/encryptionService');
const SmsService = require('../services/smsService');
const { getMissingProfileFields, isProfileComplete } = require('../middleware/auth');

const JWT_SECRET = process.env.JWT_SECRET || 'super_secret_key_movetogether';
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '7d';
const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:5173';
const MAGIC_LINK_EXPIRES_MINUTES = parseInt(process.env.MAGIC_LINK_EXPIRES_MINUTES || '15', 10);

/**
 * Récupère le slug du rôle principal de l'utilisateur dans user_role
 */
async function getUserRole(iduser) {
  try {
    const result = await db.query(
      `SELECT r.slug FROM user_role ur
       JOIN role r ON r.idrole = ur.idrole
       WHERE ur.iduser = $1 AND r.deleted_at IS NULL
       ORDER BY r.idrole ASC LIMIT 1`,
      [iduser]
    );
    return result.rows[0]?.slug || 'passager';
  } catch {
    return 'passager';
  }
}

/**
 * Attribue le rôle Passager (idrole = 1) à un utilisateur si absent
 */
async function assignPassengerRole(iduser) {
  const existing = await db.query(
    'SELECT 1 FROM user_role WHERE iduser = $1 AND idrole = 1',
    [iduser]
  );
  if (existing.rows.length === 0) {
    await db.query(
      'INSERT INTO user_role (iduser, idrole) VALUES ($1, 1) ON CONFLICT DO NOTHING',
      [iduser]
    );
  }
}

/**
 * Formate un utilisateur issu de la BDD pour la réponse JSON (en déchiffrant les champs sensibles)
 */
function formatUser(user, roleSlug) {
  const decrypted = EncryptionService.decryptUserFields(user);
  const missingFields = getMissingProfileFields(decrypted);
  return {
    iduser: decrypted.iduser,
    email: decrypted.email,
    firstname: decrypted.firstname,
    lastname: decrypted.lastname,
    sex: decrypted.sex ? decrypted.sex.trim() : null,
    birthday: decrypted.birthday,
    phonenumber: decrypted.phonenumber,
    phone_confirmed_at: decrypted.phone_confirmed_at || null,
    phoneConfirmed: Boolean(decrypted.phone_confirmed_at),
    address: decrypted.address,
    numpiece: decrypted.numpiece || null,
    scanpiece: decrypted.scanpiece || null,
    photoIdentite: decrypted.photoIdentite || decrypted.photoid || null,
    statut_piece: decrypted.statut_piece || 'en_attente',
    motif_refus_piece: decrypted.motif_refus_piece || null,
    isactive: decrypted.isactive,
    role: roleSlug || 'passager',
    profileComplete: missingFields.length === 0,
    missingFields,
  };
}

// ===========================================================================
// 1. Demande de lien magique (POST /api/auth/magic-link)
// ===========================================================================
async function requestMagicLink(req, res) {
  const { email, firstname, lastname, sex, phonenumber, referralCode } = req.body;

  if (!email || !email.includes('@')) {
    return res.status(400).json({ error: 'Adresse e-mail invalide' });
  }

  try {
    const cleanEmail = email.toLowerCase().trim();

    // A. Chercher l'utilisateur existant
    const existing = await db.query('SELECT * FROM users WHERE email = $1', [cleanEmail]);

    if (existing.rows.length === 0) {
      // Nouvel utilisateur : créer avec les données fournies
      const sexValue = sex === 'Femme' ? 'F' : 'M';
      const newUser = await db.query(
        `INSERT INTO users (email, firstname, lastname, sex, birthday, phonenumber, address, registrationdate, lastlogin, isactive)
         VALUES ($1, $2, $3, $4, '2000-01-01', $5, '', now(), now(), true)
         RETURNING *`,
        [cleanEmail, firstname || '', lastname || '', sexValue, phonenumber || '']
      );
      // Attribution automatique du rôle Passager à l'inscription
      await assignPassengerRole(newUser.rows[0].iduser);
      
      await LoyaltyService.ensureUserReferralCode(newUser.rows[0].iduser);
      if (referralCode) {
        await LoyaltyService.applyReferralCode(newUser.rows[0].iduser, referralCode);
      }
    } else if (firstname || lastname || phonenumber) {
      // Utilisateur existant : mettre à jour les données fournies
      const sexValue = sex === 'Femme' ? 'F' : 'M';
      await db.query(
        `UPDATE users SET
           firstname   = COALESCE(NULLIF($1, ''), firstname),
           lastname    = COALESCE(NULLIF($2, ''), lastname),
           sex         = COALESCE(NULLIF($3, ''), sex),
           phonenumber = COALESCE(NULLIF($4, ''), phonenumber),
           updated_at  = now()
         WHERE iduser = $5`,
        [firstname, lastname, sexValue, phonenumber, existing.rows[0].iduser]
      );
    }

    // B. Générer le token magique
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + MAGIC_LINK_EXPIRES_MINUTES * 60 * 1000);

    await db.query(
      'INSERT INTO magic_tokens (email, token, expires_at) VALUES ($1, $2, $3)',
      [cleanEmail, token, expiresAt]
    );

    const magicLink = `${FRONTEND_URL}/auth/verify?token=${token}`;

    let emailSent = false;
    if (process.env.SMTP_USER && process.env.SMTP_PASS) {
      try {
        await sendMagicLinkEmail(cleanEmail, magicLink);
        emailSent = true;
      } catch (mailErr) {
        console.error('Erreur SMTP:', mailErr.message);
      }
    }

    console.log(`Lien d'accès pour [${cleanEmail}] : ${magicLink}`);

    res.json({
      message: emailSent
        ? 'Un lien de connexion vous a été envoyé par e-mail.'
        : "Lien d'authentification généré avec succès (Mode développement).",
      token,
      magicLink,
    });
  } catch (err) {
    console.error('Erreur magic-link:', err);
    res.status(500).json({ error: 'Erreur lors du traitement de la demande' });
  }
}

// ===========================================================================
// 2. Vérification du token de lien magique (GET /api/auth/verify-magic-link)
// ===========================================================================
async function verifyMagicLink(req, res) {
  const { token } = req.query;

  if (!token) {
    return res.status(400).json({ error: 'Token manquant' });
  }

  try {
    const tokenResult = await db.query(
      'SELECT * FROM magic_tokens WHERE token = $1',
      [token]
    );

    if (tokenResult.rows.length === 0) {
      return res.status(400).json({ error: 'Ce lien de connexion est introuvable.' });
    }

    const tokenData = tokenResult.rows[0];

    const now = Date.now();
    // Fenêtre de tolérance de 2 minutes (120 secondes) pour éviter les blocages dus à :
    // - Le double déclenchement de React 18 StrictMode en développement
    // - Le double clic de l'utilisateur sur le lien
    // - L'analyse automatique préalable des liens par les filtres antispam (Gmail, Outlook Defender)
    const isRecentConsumption = tokenData.used && (
      (tokenData.used_at && (now - new Date(tokenData.used_at).getTime() < 120000)) ||
      (tokenData.created_at && (now - new Date(tokenData.created_at).getTime() < 120000))
    );

    if (tokenData.used && !isRecentConsumption) {
      return res.status(400).json({ error: 'Ce lien de connexion a déjà été utilisé (usage unique).' });
    }

    if (new Date(tokenData.expires_at) <= new Date()) {
      return res.status(400).json({
        error: 'Ce lien de connexion a expiré.',
        expiresAt: tokenData.expires_at,
        currentTime: new Date().toISOString(),
      });
    }

    const { email } = tokenData;

    // Marquer le token comme consommé avec horodatage
    if (!tokenData.used) {
      await db.query('UPDATE magic_tokens SET used = true, used_at = now() WHERE token = $1', [token]);
    }

    // Récupérer ou créer l'utilisateur
    const userResult = await db.query('SELECT * FROM users WHERE email = $1', [email]);
    let user;

    if (userResult.rows.length === 0) {
      const newUser = await db.query(
        `INSERT INTO users (email, firstname, lastname, sex, birthday, phonenumber, address, registrationdate, lastlogin, isactive)
         VALUES ($1, '', '', 'M', '2000-01-01', '', '', now(), now(), true)
         RETURNING *`,
        [email]
      );
      user = newUser.rows[0];
      // Attribuer le rôle Passager au nouvel utilisateur
      await assignPassengerRole(user.iduser);
      await LoyaltyService.ensureUserReferralCode(user.iduser);
    } else {
      user = userResult.rows[0];
      await db.query('UPDATE users SET lastlogin = now(), updated_at = now() WHERE iduser = $1', [user.iduser]);
      // S'assurer que le rôle Passager existe (migration des anciens comptes)
      await assignPassengerRole(user.iduser);
      await LoyaltyService.ensureUserReferralCode(user.iduser);
    }

    // Récupérer le rôle actif
    const roleSlug = await getUserRole(user.iduser);

    // Émettre le JWT de session
    const sessionToken = jwt.sign(
      { iduser: user.iduser, email: user.email, role: roleSlug },
      JWT_SECRET,
      { expiresIn: JWT_EXPIRES_IN }
    );

    // Enregistrer la session
    try {
      const userAgent = req.headers['user-agent'] || 'Inconnu';
      const ipAddress = (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || req.ip || '127.0.0.1')
        .toString()
        .slice(0, 45);

      await SessionService.createSession({
        iduser: user.iduser,
        token: sessionToken,
        userAgent,
        ipAddress,
      });
    } catch (sessionErr) {
      console.error('Erreur enregistrement user_sessions:', sessionErr.message);
    }

    const formattedUser = formatUser(user, roleSlug);

    res.json({
      message: 'Connexion réussie',
      token: sessionToken,
      user: formattedUser,
      profileComplete: formattedUser.profileComplete,
    });
  } catch (err) {
    console.error('Erreur vérification:', err);
    res.status(500).json({ error: 'Erreur serveur lors de la validation' });
  }
}

// ===========================================================================
// 3. Profil connecté + indicateurs de complétude (GET /api/auth/me)
// ===========================================================================
async function getCurrentUser(req, res) {
  try {
    const userResult = await db.query(
      'SELECT * FROM users WHERE iduser = $1 AND isactive = true AND deleted_at IS NULL',
      [req.user.iduser]
    );

    if (userResult.rows.length === 0) {
      return res.status(404).json({ error: 'Utilisateur introuvable' });
    }

    const user = userResult.rows[0];
    const roleSlug = await getUserRole(user.iduser);

    // Vérification de l'état de préparation pour être conducteur
    const docResult = await db.query(
      'SELECT * FROM document WHERE iduser = $1 AND deleted_at IS NULL LIMIT 1',
      [user.iduser]
    );
    const carResult = await db.query(
      'SELECT * FROM car WHERE iduser = $1 AND deleted_at IS NULL LIMIT 1',
      [user.iduser]
    );
    const doc = docResult.rows[0];
    const car = carResult.rows[0];

    const isDocExpired = Boolean(
      doc?.permis_expiration && new Date(doc.permis_expiration) <= new Date()
    );

    const missingDocFields = [];
    if (!doc?.numpermis) missingDocFields.push('numpermis');
    if (!doc?.scanpermis) missingDocFields.push('scanpermis');
    if (!doc?.permis_expiration) missingDocFields.push('permis_expiration');
    if (!doc?.certificatapt) missingDocFields.push('certificatapt');
    if (!doc?.certificatapt_scan) missingDocFields.push('certificatapt_scan');

    const missingCarFields = [];
    if (!car?.mark) missingCarFields.push('mark');
    if (!car?.model) missingCarFields.push('model');
    if (!car?.registrationnumber) missingCarFields.push('registrationnumber');
    if (!car?.nbrplaces) missingCarFields.push('nbrplaces');

    const driverReady = {
      documentComplete: Boolean(doc?.numpermis && doc?.scanpermis && !isDocExpired && doc?.statut !== 'refuse'),
      carComplete: Boolean(car?.mark && car?.model && car?.registrationnumber && car?.nbrplaces),
      documentStatus: doc?.statut || 'aucun',
      documentRejectionReason: doc?.motif_refus || null,
      isExpired: isDocExpired,
      missingDocFields,
      missingCarFields,
    };

    const formattedUser = formatUser(user, roleSlug);

    res.json({
      user: formattedUser,
      profileComplete: formattedUser.profileComplete,
      missingFields: formattedUser.missingFields,
      driverReady,
    });
  } catch (err) {
    console.error('Erreur getCurrentUser:', err);
    res.status(500).json({ error: 'Erreur lors de la récupération du profil' });
  }
}

// ===========================================================================
// 4. Mise à jour du profil (PUT /api/auth/profile)
//    Les données d'identité sensibles sont chiffrées avant écriture en BDD
// ===========================================================================
async function updateProfile(req, res) {
  const userId = req.user?.iduser || req.body.iduser;
  const { firstname, lastname, sex, birthday, phonenumber, address, numpiece, scanpiece, photoIdentite, photoId, email } = req.body;
  const avatarUrl = photoIdentite || photoId || null;

  try {
    // Chiffrer les données sensibles (numpiece) et les chemins des documents/photos avant persistance en BDD
    const encryptedNumpiece = numpiece ? EncryptionService.encrypt(numpiece) : undefined;
    const encryptedScanpiece = scanpiece ? EncryptionService.encrypt(scanpiece) : undefined;
    const encryptedAvatar = avatarUrl ? EncryptionService.encrypt(avatarUrl) : undefined;

    let result;
    const params = [
      firstname || null,
      lastname || null,
      sex || null,
      birthday || null,
      phonenumber || null,
      address || null,
      encryptedNumpiece || null,
      encryptedScanpiece || null,
      encryptedAvatar || null,
    ];

    if (userId) {
      params.push(userId);
      result = await db.query(
        `UPDATE users
         SET firstname     = COALESCE($1, firstname),
             lastname      = COALESCE($2, lastname),
             sex           = COALESCE($3, sex),
             birthday      = COALESCE($4, birthday),
             phonenumber   = COALESCE($5, phonenumber),
             address       = COALESCE($6, address),
             numpiece      = COALESCE($7, numpiece),
             scanpiece     = COALESCE($8, scanpiece),
             "photoIdentite" = COALESCE($9, "photoIdentite"),
             updated_at    = now()
         WHERE iduser = $10
         RETURNING *`,
        params
      );
    } else if (email) {
      params.push(email.toLowerCase());
      result = await db.query(
        `UPDATE users
         SET firstname     = COALESCE($1, firstname),
             lastname      = COALESCE($2, lastname),
             sex           = COALESCE($3, sex),
             birthday      = COALESCE($4, birthday),
             phonenumber   = COALESCE($5, phonenumber),
             address       = COALESCE($6, address),
             numpiece      = COALESCE($7, numpiece),
             scanpiece     = COALESCE($8, scanpiece),
             "photoIdentite" = COALESCE($9, "photoIdentite"),
             updated_at    = now()
         WHERE email = $10
         RETURNING *`,
        params
      );
    } else {
      return res.status(400).json({ error: 'Identifiant utilisateur ou e-mail manquant' });
    }

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Utilisateur non trouvé' });
    }

    const updatedUser = result.rows[0];
    const roleSlug = await getUserRole(updatedUser.iduser);
    const formattedUser = formatUser(updatedUser, roleSlug);

    res.json({
      message: 'Profil mis à jour avec succès',
      user: formattedUser,
      profileComplete: formattedUser.profileComplete,
      missingFields: formattedUser.missingFields,
    });
  } catch (err) {
    console.error('Erreur mise à jour profil:', err);
    res.status(500).json({ error: 'Erreur lors de la mise à jour des données utilisateur' });
  }
}

// ===========================================================================
// 5. Devenir conducteur (POST /api/auth/become-driver)
//    Vérifie document + véhicule et attribue le rôle Conducteur (idrole = 2)
// ===========================================================================
async function becomeDriver(req, res) {
  const iduser = req.user.iduser;

  try {
    // A. Vérifier que les documents conducteur sont présents, non expirés et non refusés
    const docResult = await db.query(
      'SELECT * FROM document WHERE iduser = $1 AND deleted_at IS NULL LIMIT 1',
      [iduser]
    );
    const doc = docResult.rows[0];

    // Vérifier si le permis est expiré
    const isDocExpired = Boolean(
      doc?.permis_expiration && new Date(doc.permis_expiration) <= new Date()
    );

    const isDocRejected = doc?.statut === 'refuse';

    const documentComplete = Boolean(
      doc && doc.numpermis && doc.scanpermis && !isDocExpired && !isDocRejected
    );

    if (isDocExpired) {
      return res.status(422).json({
        error: 'Votre permis de conduire est expiré. Veuillez mettre à jour votre document avant de devenir conducteur.',
        isExpired: true,
      });
    }

    if (isDocRejected) {
      return res.status(422).json({
        error: `Vos documents conducteur ont été refusés. Motif : ${doc.motif_refus || 'Non conforme'}. Veuillez les mettre à jour.`,
        isRejected: true,
        rejectionReason: doc.motif_refus,
      });
    }

    // B. Vérifier qu'au moins un véhicule valide est enregistré
    const carResult = await db.query(
      'SELECT * FROM car WHERE iduser = $1 AND deleted_at IS NULL LIMIT 1',
      [iduser]
    );
    const car = carResult.rows[0];

    const carComplete = Boolean(
      car && car.mark && car.model && car.registrationnumber && car.nbrplaces
    );

    if (!documentComplete || !carComplete) {
      return res.status(422).json({
        error: 'Dossier conducteur incomplet. Veuillez compléter vos documents et votre véhicule.',
        documentComplete,
        carComplete,
        requiredDoc: { numpermis: !doc?.numpermis, scanpermis: !doc?.scanpermis },
        requiredCar: {
          mark: !car?.mark,
          model: !car?.model,
          registrationnumber: !car?.registrationnumber,
          nbrplaces: !car?.nbrplaces,
        },
      });
    }

    // C. Vérifier que le profil utilisateur est complet
    const userResult = await db.query('SELECT * FROM users WHERE iduser = $1', [iduser]);
    const user = userResult.rows[0];

    if (!isProfileComplete(user)) {
      return res.status(422).json({
        error: 'Votre profil personnel est incomplet. Veuillez renseigner tous vos champs obligatoires avant de devenir conducteur.',
        profileComplete: false,
      });
    }

    // D. Attribuer le rôle Conducteur (idrole = 2) si absent
    await db.query(
      'INSERT INTO user_role (iduser, idrole) VALUES ($1, 2) ON CONFLICT DO NOTHING',
      [iduser]
    );

    console.log(`Rôle Conducteur attribué à l'utilisateur ${iduser}`);

    res.json({
      message: 'Votre rôle de conducteur a été activé avec succès. Vous pouvez désormais publier des trajets.',
      role: 'conducteur',
    });
  } catch (err) {
    console.error('Erreur become-driver:', err);
    res.status(500).json({ error: "Erreur lors de l'attribution du rôle conducteur" });
  }
}

// ===========================================================================
// 6. Déconnexion côté serveur (POST /api/auth/logout)
//    Invalidation du jeton dans la table user_sessions
// ===========================================================================
async function logout(req, res) {
  try {
    const token =
      req.token ||
      (req.headers['authorization']?.startsWith('Bearer ') &&
        req.headers['authorization'].split(' ')[1]) ||
      req.body?.token;

    if (token) {
      await SessionService.revokeSession(token);
      console.log('Session révoquée avec succès dans user_sessions');
    }

    res.json({
      success: true,
      message: 'Session révoquée avec succès dans user_sessions. Vous êtes déconnecté.',
    });
  } catch (err) {
    console.error('Erreur logout:', err);
    res.status(500).json({ error: 'Erreur lors de la déconnexion' });
  }
}

// ===========================================================================
// 7. Sessions actives (GET /api/auth/sessions)
// ===========================================================================
async function getSessions(req, res) {
  try {
    const sessions = await SessionService.getUserActiveSessions(req.user.iduser, req.token);
    res.json({ total: sessions.length, sessions });
  } catch (err) {
    console.error('Erreur get sessions:', err);
    res.status(500).json({ error: 'Erreur lors de la récupération des sessions' });
  }
}

// ===========================================================================
// 8. Déconnecter tous les autres appareils (POST /api/auth/logout-all)
// ===========================================================================
async function logoutAll(req, res) {
  try {
    await SessionService.revokeOtherSessions(req.user.iduser, req.token);
    res.json({ message: 'Toutes les autres sessions ont été révoquées avec succès.' });
  } catch (err) {
    console.error('Erreur logout-all:', err);
    res.status(500).json({ error: 'Erreur lors de la révocation des sessions' });
  }
}

// ===========================================================================
// 9. Envoi du code SMS OTP (POST /api/auth/send-phone-otp)
// ===========================================================================
async function sendPhoneOtp(req, res) {
  const { phonenumber } = req.body;
  const iduser = req.user?.iduser || null;

  try {
    const result = await SmsService.sendOtp({ phonenumber, iduser });
    res.json(result);
  } catch (err) {
    console.error('Erreur sendPhoneOtp:', err.message);
    res.status(400).json({ error: err.message || "Erreur lors de l'envoi du code SMS" });
  }
}

// ===========================================================================
// 10. Vérification du code SMS OTP (POST /api/auth/verify-phone-otp)
// ===========================================================================
async function verifyPhoneOtp(req, res) {
  const { phonenumber, code } = req.body;
  const iduser = req.user?.iduser || null;

  try {
    const result = await SmsService.verifyOtp({ phonenumber, code, iduser });
    if (!result.success) {
      return res.status(400).json(result);
    }
    res.json(result);
  } catch (err) {
    console.error('Erreur verifyPhoneOtp:', err);
    res.status(500).json({ error: 'Erreur lors de la vérification du code SMS' });
  }
}

// ===========================================================================
// 11. Désactivation temporaire du compte (POST /api/auth/deactivate-account)
// ===========================================================================
async function deactivateAccount(req, res) {
  const iduser = req.user?.iduser;
  if (!iduser) {
    return res.status(401).json({ error: 'Non authentifié' });
  }

  try {
    // Désactiver le compte
    await db.query(
      'UPDATE users SET isactive = false, updated_at = now() WHERE iduser = $1',
      [iduser]
    );

    // Révoquer toutes les sessions de l'utilisateur dans user_sessions
    await db.query(
      'UPDATE user_sessions SET is_revoked = true WHERE iduser = $1',
      [iduser]
    );

    res.json({
      success: true,
      message: 'Votre compte a été désactivé temporairement. Vos sessions actives ont été révoquées.',
    });
  } catch (err) {
    console.error('Erreur deactivateAccount:', err);
    res.status(500).json({ error: 'Erreur lors de la désactivation du compte' });
  }
}

// ===========================================================================
// 12. Suppression définitive conforme APDP / RGPD (POST /api/auth/delete-account)
// ===========================================================================
async function deleteAccount(req, res) {
  const iduser = req.user?.iduser;
  const { confirmation } = req.body;

  if (!iduser) {
    return res.status(401).json({ error: 'Non authentifié' });
  }

  if (confirmation !== 'SUPPRIMER') {
    return res.status(400).json({
      error: 'Veuillez confirmer la suppression en saisissant le mot SUPPRIMER.',
    });
  }

  try {
    // 1. Soft-delete et anonymisation irréversible des données personnelles (APDP / Code du numérique béninois & RGPD)
    await db.query(
      `UPDATE users
       SET firstname = 'Utilisateur',
           lastname = 'Supprimé',
           email = 'deleted_' || iduser || '@anonymized.local',
           phonenumber = NULL,
           phone_confirmed_at = NULL,
           numpiece = NULL,
           scanpiece = NULL,
           "photoIdentite" = NULL,
           address = NULL,
           birthday = NULL,
           sex = NULL,
           isactive = false,
           deleted_at = now(),
           updated_at = now()
       WHERE iduser = $1`,
      [iduser]
    );

    // 2. Révoquer immédiatement toutes les sessions actives dans user_sessions
    await db.query(
      'UPDATE user_sessions SET is_revoked = true WHERE iduser = $1',
      [iduser]
    );

    // 3. Marquer comme supprimés les documents et véhicules associés
    await db.query('UPDATE document SET deleted_at = now() WHERE iduser = $1', [iduser]);
    await db.query('UPDATE car SET deleted_at = now() WHERE iduser = $1', [iduser]);

    console.log(`Compte utilisateur ${iduser} supprimé et anonymisé conformément APDP/RGPD.`);

    res.json({
      success: true,
      message:
        'Votre compte et toutes vos données personnelles ont été supprimés et anonymisés conformément aux dispositions de l’APDP et du RGPD.',
    });
  } catch (err) {
    console.error('Erreur deleteAccount:', err);
    res.status(500).json({ error: 'Erreur lors de la suppression du compte' });
  }
}

module.exports = {
  requestMagicLink,
  verifyMagicLink,
  getCurrentUser,
  updateProfile,
  becomeDriver,
  logout,
  getSessions,
  logoutAll,
  sendPhoneOtp,
  verifyPhoneOtp,
  deactivateAccount,
  deleteAccount,
};
