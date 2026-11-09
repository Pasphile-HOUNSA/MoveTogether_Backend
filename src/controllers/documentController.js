const path = require('path');
const db = require('../config/database');
const StorageService = require('../services/storageService');
const EncryptionService = require('../services/encryptionService');
const { sendEmail } = require('../services/mailer');

/**
 * 4.1 & 4.2 : Upload de fichier vers Supabase Storage
 * Reçoit un fichier via multer (buffer en mémoire) et l'envoie vers Supabase Storage.
 */
async function uploadFile(req, res) {
  try {
    const file = req.file;
    const { docType } = req.body;
    const iduser = req.user.iduser;

    if (!file) {
      return res.status(400).json({ error: 'Aucun fichier reçu.' });
    }

    const isAvatar = docType === 'photoid';
    const bucket = isAvatar ? 'avatars' : 'documents';

    // Encoder le type MIME dans le nom de fichier pour le retrouver lors du déchiffrement
    const safeMime = file.mimetype.replace('/', '_');
    const timestamp = Date.now();
    const destinationPath = `user_${iduser}/${docType || 'doc'}_${timestamp}_${safeMime}.enc`;

    // Chiffrer le buffer avant téléversement
    const encryptedBuffer = EncryptionService.encryptFileBuffer(file.buffer);

    const { path: storedPath } = await StorageService.uploadFile(
      bucket,
      destinationPath,
      encryptedBuffer,
      'application/octet-stream'  // MIME générique car chiffré
    );

    // Retourner une URL sécurisée vers l'API de déchiffrement au lieu de l'URL publique brute
    const secureFileUrl = `/api/documents/file/${bucket}/${encodeURIComponent(storedPath)}`;

    return res.status(200).json({
      success: true,
      message: 'Fichier chiffré et téléversé avec succès sur Supabase Storage.',
      fileUrl: secureFileUrl,
      filePath: storedPath,
      bucket,
      encrypted: true,
    });
  } catch (error) {
    console.error('Erreur uploadFile:', error);
    return res.status(500).json({ error: error.message || 'Erreur lors du téléversement du fichier.' });
  }
}

/**
 * 4.1, 4.2 & 4.3 : Récupère l'ensemble des documents de l'utilisateur connecté
 */
async function getMyDocuments(req, res) {
  try {
    const iduser = req.user.iduser;

    // 1. Documents conducteur
    const docResult = await db.query(
      `SELECT iddocument, numpermis, permis_expiration, scanpermis, certificatapt, certificatapt_scan,
              statut, motif_refus, valide_le, updated_at
       FROM document
       WHERE iduser = $1 AND deleted_at IS NULL
       LIMIT 1`,
      [iduser]
    );

    const doc = docResult.rows[0] || null;

    // 2. Pièce d'identité et photo de profil (table users)
    const userResult = await db.query(
      `SELECT numpiece, scanpiece, "photoIdentite", statut_piece, motif_refus_piece
       FROM users
       WHERE iduser = $1`,
      [iduser]
    );

    const userDoc = userResult.rows[0] || {};
    let decryptedNumpiece = null;
    if (userDoc.numpiece) {
      try {
        decryptedNumpiece = EncryptionService.decrypt(userDoc.numpiece);
      } catch {
        decryptedNumpiece = userDoc.numpiece;
      }
    }

    const decryptedScanPiece = userDoc.scanpiece ? EncryptionService.decrypt(userDoc.scanpiece) : null;
    const decryptedPhotoIdentite = userDoc.photoIdentite ? EncryptionService.decrypt(userDoc.photoIdentite) : null;

    // Calcul de l'expiration du permis
    let isExpired = false;
    let daysUntilExpiration = null;
    if (doc && doc.permis_expiration) {
      const expirationDate = new Date(doc.permis_expiration);
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      const diffTime = expirationDate - today;
      daysUntilExpiration = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
      isExpired = daysUntilExpiration <= 0;
    }

    const decryptedScanPermis = doc && doc.scanpermis ? EncryptionService.decrypt(doc.scanpermis) : null;
    const decryptedCertificatAptScan = doc && doc.certificatapt_scan ? EncryptionService.decrypt(doc.certificatapt_scan) : null;

    return res.status(200).json({
      success: true,
      driverDocument: doc ? {
        iddocument: doc.iddocument,
        numPermis: doc.numpermis,
        permis_expiration: doc.permis_expiration ? doc.permis_expiration.toISOString().split('T')[0] : null,
        scanPermis: decryptedScanPermis,
        certificatApt: doc.certificatapt,
        certificatApt_scan: decryptedCertificatAptScan,
        statut: doc.statut || 'en_attente',
        motif_refus: doc.motif_refus || null,
        valide_le: doc.valide_le,
        isExpired,
        daysUntilExpiration,
        isComplete: Boolean(doc.numpermis && doc.permis_expiration && doc.scanpermis && doc.certificatapt && doc.certificatapt_scan),
      } : null,
      identityDocument: {
        numPiece: decryptedNumpiece,
        scanPiece: decryptedScanPiece,
        photoIdentite: decryptedPhotoIdentite,
        photoId: decryptedPhotoIdentite,
        statut_piece: userDoc.statut_piece || 'en_attente',
        motif_refus_piece: userDoc.motif_refus_piece || null,
        isComplete: Boolean(decryptedNumpiece && decryptedScanPiece),
      },
    });
  } catch (error) {
    console.error('Erreur getMyDocuments:', error);
    return res.status(500).json({ error: 'Erreur lors de la récupération de vos documents.' });
  }
}

/**
 * 4.2 & 4.3 : Enregistrer ou mettre à jour les documents conducteur
 */
async function saveDriverDocuments(req, res) {
  try {
    const iduser = req.user.iduser;
    const { numPermis, permis_expiration, scanPermis, certificatApt, certificatApt_scan } = req.body;

    if (!numPermis || !permis_expiration) {
      return res.status(400).json({ error: 'Le numéro de permis et sa date d\'expiration sont obligatoires.' });
    }

    // Vérifier si la date d'expiration est déjà passée
    const expDate = new Date(permis_expiration);
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    if (expDate <= today) {
      return res.status(400).json({
        error: 'Votre permis de conduire est déjà expiré. Veuillez fournir un document en cours de validité.',
      });
    }

    // Chiffrer les chemins des scans conducteur avant enregistrement en base de données
    const encryptedScanPermis = scanPermis ? EncryptionService.encrypt(scanPermis) : null;
    const encryptedCertificatScan = certificatApt_scan ? EncryptionService.encrypt(certificatApt_scan) : null;

    // Enregistrement / Upsert dans la table document
    const query = `
      INSERT INTO document (iduser, numpermis, permis_expiration, scanpermis, certificatapt, certificatapt_scan, statut, motif_refus, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, 'en_attente', NULL, NOW())
      ON CONFLICT (iduser) DO UPDATE SET
        numpermis = EXCLUDED.numpermis,
        permis_expiration = EXCLUDED.permis_expiration,
        scanpermis = COALESCE(EXCLUDED.scanpermis, document.scanpermis),
        certificatapt = COALESCE(EXCLUDED.certificatapt, document.certificatapt),
        certificatapt_scan = COALESCE(EXCLUDED.certificatapt_scan, document.certificatapt_scan),
        statut = 'en_attente',
        motif_refus = NULL,
        updated_at = NOW()
      RETURNING *;
    `;

    const result = await db.query(query, [
      iduser,
      numPermis.trim(),
      permis_expiration,
      encryptedScanPermis,
      certificatApt ? certificatApt.trim() : null,
      encryptedCertificatScan,
    ]);

    // Ajouter une notification de confirmation de soumission
    await db.query(
      `INSERT INTO notification (iduser, message, lu, created_at)
       VALUES ($1, $2, false, NOW())`,
      [
        iduser,
        'Vos documents conducteur ont été enregistrés avec succès et sont en attente de validation.',
      ]
    );

    return res.status(200).json({
      success: true,
      message: 'Vos documents ont été enregistrés et sont désormais en attente de validation.',
      document: result.rows[0],
    });
  } catch (error) {
    console.error('Erreur saveDriverDocuments:', error);
    return res.status(500).json({ error: 'Erreur lors de l\'enregistrement de vos documents conducteur.' });
  }
}

/**
 * 4.1 : Enregistrer ou mettre à jour la pièce d'identité et la photo de profil (table users)
 */
async function saveIdentityDocuments(req, res) {
  try {
    const iduser = req.user.iduser;
    const { numPiece, scanPiece, photoId, photoIdentite } = req.body;
    const avatar = photoIdentite || photoId || null;

    let encryptedNumpiece = null;
    if (numPiece && numPiece.trim()) {
      encryptedNumpiece = EncryptionService.encrypt(numPiece.trim());
    }

    // Chiffrer les chemins de la pièce d'identité et de l'avatar avant enregistrement en BDD
    const encryptedScanPiece = scanPiece ? EncryptionService.encrypt(scanPiece) : null;
    const encryptedAvatar = avatar ? EncryptionService.encrypt(avatar) : null;

    await db.query(
      `UPDATE users
       SET numpiece = COALESCE($1, numpiece),
           scanpiece = COALESCE($2, scanpiece),
           "photoIdentite" = COALESCE($3, "photoIdentite"),
           statut_piece = 'en_attente',
           motif_refus_piece = NULL,
           updated_at = NOW()
       WHERE iduser = $4`,
      [encryptedNumpiece, encryptedScanPiece, encryptedAvatar, iduser]
    );

    // Notification utilisateur
    await db.query(
      `INSERT INTO notification (iduser, message, lu, created_at)
       VALUES ($1, $2, false, NOW())`,
      [
        iduser,
        'Votre pièce d\'identité a été téléversée avec succès et est en cours d\'examen.',
      ]
    );

    return res.status(200).json({
      success: true,
      message: 'Votre pièce d\'identité a été mise à jour avec succès.',
    });
  } catch (error) {
    console.error('Erreur saveIdentityDocuments:', error);
    return res.status(500).json({ error: 'Erreur lors de l\'enregistrement de votre pièce d\'identité.' });
  }
}

/**
 * 4.3 : Workflow de validation d'un document conducteur (Action Admin)
 * Permet de passer le statut à 'valide' ou 'refuse' avec un motif de refus obligatoire en cas de rejet.
 */
async function reviewDriverDocument(req, res) {
  try {
    const { iddocument } = req.params;
    const { statut, motif_refus } = req.body;

    if (!['valide', 'refuse', 'en_attente'].includes(statut)) {
      return res.status(400).json({ error: 'Statut invalide. Valeurs autorisées: valide, refuse, en_attente.' });
    }

    if (statut === 'refuse' && (!motif_refus || !motif_refus.trim())) {
      return res.status(400).json({ error: 'Un motif de refus doit obligatoirement être spécifié.' });
    }

    // Récupérer l'utilisateur concerné
    const docQuery = await db.query(
      'SELECT iduser, numpermis FROM document WHERE iddocument = $1',
      [iddocument]
    );

    if (docQuery.rows.length === 0) {
      return res.status(404).json({ error: 'Document introuvable.' });
    }

    const { iduser, numpermis } = docQuery.rows[0];

    // Mise à jour du document
    await db.query(
      `UPDATE document
       SET statut = $1,
           motif_refus = $2,
           valide_le = CASE WHEN $1 = 'valide' THEN NOW() ELSE NULL END,
           updated_at = NOW()
       WHERE iddocument = $3`,
      [statut, statut === 'refuse' ? motif_refus.trim() : null, iddocument]
    );

    // Création de la notification adaptée
    let notifMessage = '';
    if (statut === 'valide') {
      notifMessage = `Félicitations ! Vos documents de conduite (Permis n° ${numpermis}) ont été validés avec succès. Vous pouvez désormais publier des trajets.`;
    } else if (statut === 'refuse') {
      notifMessage = `Votre dossier conducteur (Permis n° ${numpermis}) a été refusé. Motif : ${motif_refus.trim()}. Veuillez téléverser un document conforme pour régulariser votre situation.`;
    } else {
      notifMessage = `Vos documents conducteur sont passés en cours d'examen.`;
    }

    await db.query(
      `INSERT INTO notification (iduser, message, lu, created_at)
       VALUES ($1, $2, false, NOW())`,
      [iduser, notifMessage]
    );

    // Envoi d'un e-mail d'alerte à l'utilisateur
    try {
      const userRes = await db.query('SELECT email, firstname FROM users WHERE iduser = $1', [iduser]);
      const user = userRes.rows[0];
      if (user && user.email) {
        const subject = statut === 'valide' 
          ? 'MoveTogether - Vos documents de conducteur sont validés !' 
          : 'MoveTogether - Mise à jour requise pour vos documents de conducteur';
        
        await sendEmail({
          to: user.email,
          subject,
          text: `Bonjour ${user.firstname || ''},\n\n${notifMessage}\n\nL'équipe MoveTogether`,
          html: `<p>Bonjour <strong>${user.firstname || ''}</strong>,</p><p>${notifMessage}</p><p>Cordialement,<br>L'équipe MoveTogether</p>`,
        });
      }
    } catch (mailErr) {
      console.warn('Avertissement e-mail notification non délivré:', mailErr.message);
    }

    return res.status(200).json({
      success: true,
      message: `Document mis à jour avec le statut : ${statut}.`,
    });
  } catch (error) {
    console.error('Erreur reviewDriverDocument:', error);
    return res.status(500).json({ error: 'Erreur lors de la mise à jour du statut du document.' });
  }
}

/**
 * 4.3 : Workflow de validation de la pièce d'identité (Action Admin)
 */
async function reviewIdentityDocument(req, res) {
  try {
    const { iduser } = req.params;
    const { statut, motif_refus } = req.body;

    if (!['valide', 'refuse', 'en_attente'].includes(statut)) {
      return res.status(400).json({ error: 'Statut invalide.' });
    }

    if (statut === 'refuse' && (!motif_refus || !motif_refus.trim())) {
      return res.status(400).json({ error: 'Un motif de refus doit obligatoirement être spécifié.' });
    }

    await db.query(
      `UPDATE users
       SET statut_piece = $1,
           motif_refus_piece = $2,
           updated_at = NOW()
       WHERE iduser = $3`,
      [statut, statut === 'refuse' ? motif_refus.trim() : null, iduser]
    );

    const notifMessage = statut === 'valide'
      ? 'Votre pièce d\'identité a été validée avec succès.'
      : `Votre pièce d'identité a été refusée. Motif : ${motif_refus.trim()}. Veuillez fournir une nouvelle pièce conforme.`;

    await db.query(
      `INSERT INTO notification (iduser, message, lu, created_at)
       VALUES ($1, $2, false, NOW())`,
      [iduser, notifMessage]
    );

    return res.status(200).json({
      success: true,
      message: `Pièce d'identité mise à jour avec le statut : ${statut}.`,
    });
  } catch (error) {
    console.error('Erreur reviewIdentityDocument:', error);
    return res.status(500).json({ error: 'Erreur lors de la validation de la pièce d\'identité.' });
  }
}

/**
 * Sert un fichier déchiffré à l'utilisateur authentifié.
 * GET /api/documents/file/:bucket/:filePath
 * Seul le propriétaire du fichier ou un admin peut y accéder.
 */
async function serveDecryptedFile(req, res) {
  try {
    const { bucket, filePath } = req.params;
    const iduser = req.user.iduser;
    const decodedPath = decodeURIComponent(filePath);

    // Vérification d'accès : le fichier doit appartenir à l'utilisateur connecté
    const userFolder = `user_${iduser}/`;
    const isAdmin = req.user.role === 'administrateur';
    if (!decodedPath.startsWith(userFolder) && !isAdmin) {
      return res.status(403).json({ error: 'Accès non autorisé à ce fichier.' });
    }

    // Valider le nom du bucket
    if (!['avatars', 'documents'].includes(bucket)) {
      return res.status(400).json({ error: 'Bucket invalide.' });
    }

    // Télécharger le fichier chiffré depuis Supabase
    const encryptedBuffer = await StorageService.downloadFile(bucket, decodedPath);

    // Déterminer si le fichier est chiffré (extension .enc)
    if (decodedPath.endsWith('.enc')) {
      // Déchiffrer
      const decryptedBuffer = EncryptionService.decryptFileBuffer(encryptedBuffer);

      // Extraire le type MIME depuis le nom de fichier
      const filenameMatch = decodedPath.match(/_([a-z]+_[a-z0-9.+-]+)\.enc$/i);
      let contentType = 'application/octet-stream';
      if (filenameMatch) {
        contentType = filenameMatch[1].replace('_', '/');
      }

      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.setHeader('Content-Disposition', 'inline');
      return res.send(decryptedBuffer);
    } else {
      // Fichier non chiffré (ancien fichier) — le servir tel quel
      const ext = path.extname(decodedPath).toLowerCase();
      const mimeMap = {
        '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
        '.webp': 'image/webp', '.pdf': 'application/pdf',
      };
      res.setHeader('Content-Type', mimeMap[ext] || 'application/octet-stream');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      return res.send(encryptedBuffer);
    }
  } catch (error) {
    console.error('Erreur serveDecryptedFile:', error);
    return res.status(500).json({ error: 'Impossible de récupérer le fichier.' });
  }
}

module.exports = {
  uploadFile,
  getMyDocuments,
  saveDriverDocuments,
  saveIdentityDocuments,
  reviewDriverDocument,
  reviewIdentityDocument,
  serveDecryptedFile,
};
