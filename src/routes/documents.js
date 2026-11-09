const express = require('express');
const multer = require('multer');
const { authenticateToken, requireCompleteProfile } = require('../middleware/auth');
const documentController = require('../controllers/documentController');

const router = express.Router();

// Configuration de Multer : stockage en mémoire tampon (Buffer)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024, // Limite max : 5 Mo
  },
  fileFilter: (req, file, cb) => {
    const allowedMimes = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
    if (allowedMimes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Format de fichier non autorisé. Formats acceptés : JPG, PNG, WEBP, PDF.'));
    }
  },
});

/**
 * 4.1 & 4.2 : Téléversement d'un document ou scan vers Supabase Storage
 * POST /api/documents/upload
 * Content-Type: multipart/form-data (champ 'file', champ optionnel 'docType')
 */
router.post('/upload', authenticateToken, upload.single('file'), documentController.uploadFile);

/**
 * 4.1 & 4.2 : Récupérer mes documents et leur statut
 * GET /api/documents/me
 */
router.get('/me', authenticateToken, documentController.getMyDocuments);

/**
 * 4.2 & 4.3 : Enregistrer ou mettre à jour les documents conducteur
 * Exige un profil utilisateur complet (table users) au préalable
 * POST /api/documents
 */
router.post('/', authenticateToken, requireCompleteProfile, documentController.saveDriverDocuments);

/**
 * 4.1 : Enregistrer ou mettre à jour la pièce d'identité
 * POST /api/documents/identity
 */
router.post('/identity', authenticateToken, documentController.saveIdentityDocuments);

/**
 * Sert un fichier déchiffré (photo de profil, scan, etc.)
 * GET /api/documents/file/:bucket/:filePath
 */
router.get('/file/:bucket/:filePath', authenticateToken, documentController.serveDecryptedFile);

/**
 * 4.3 : Workflow de validation (Action d'administration ou simulation)
 * PATCH /api/documents/:iddocument/status
 */
router.patch('/:iddocument/status', authenticateToken, documentController.reviewDriverDocument);

/**
 * 4.3 : Workflow de validation de la pièce d'identité
 * PATCH /api/documents/identity/:iduser/status
 */
router.patch('/identity/:iduser/status', authenticateToken, documentController.reviewIdentityDocument);

module.exports = router;
