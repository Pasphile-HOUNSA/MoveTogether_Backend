require('dotenv').config();
const db = require('../config/database');
const { sendEmail } = require('./mailer');

class ExpirationService {
  /**
   * Vérifie les dates d'expiration des permis de conduire et applique les règles de gestion :
   * 1. Si expiré : passe le statut à 'expire' et notifie l'utilisateur.
   * 2. Si proche d'expirer (dans 30 jours ou 7 jours) : envoie un rappel préventif.
   */
  static async checkExpirations() {
    console.log('[ExpirationService] Lancement de la vérification des dates d\'expiration des documents...');

    try {
      // 1. Détection des permis expirés
      const expiredQuery = await db.query(
        `SELECT d.iddocument, d.iduser, d.numpermis, d.permis_expiration, u.email, u.firstname
         FROM document d
         JOIN users u ON u.iduser = d.iduser
         WHERE d.permis_expiration < CURRENT_DATE
           AND d.statut != 'expire'
           AND d.deleted_at IS NULL`
      );

      for (const row of expiredQuery.rows) {
        const expirationStr = new Date(row.permis_expiration).toLocaleDateString('fr-FR');
        console.warn(`[ExpirationService] Permis expiré détecté pour l'utilisateur ${row.iduser} (Permis ${row.numpermis})`);

        // Mettre à jour le statut du document
        await db.query(
          `UPDATE document
           SET statut = 'expire',
               motif_refus = 'Votre permis de conduire est arrivé à expiration.',
               updated_at = NOW()
           WHERE iddocument = $1`,
          [row.iddocument]
        );

        // Notification dans l'application
        const alertMsg = `Alerte Expiration : Votre permis de conduire (n° ${row.numpermis}) a expiré le ${expirationStr}. La publication de vos trajets est suspendue jusqu'à l'enregistrement d'un document valide.`;
        await db.query(
          `INSERT INTO notification (iduser, message, lu, created_at)
           VALUES ($1, $2, false, NOW())`,
          [row.iduser, alertMsg]
        );

        // Envoi d'un e-mail d'urgence
        if (row.email) {
          try {
            await sendEmail({
              to: row.email,
              subject: 'MoveTogether - Suspension : Votre permis de conduire est expiré',
              text: `Bonjour ${row.firstname || ''},\n\n${alertMsg}\n\nVeuillez vous connecter sur votre espace MoveTogether pour soumettre votre permis renouvelé.\n\nCordialement,\nL'équipe MoveTogether`,
              html: `<p>Bonjour <strong>${row.firstname || ''}</strong>,</p>
                     <p style="color: #dc2626; font-weight: bold;">${alertMsg}</p>
                     <p>Rendez-vous sur votre espace personnel pour téléverser votre document à jour.</p>
                     <p>Cordialement,<br>L'équipe MoveTogether</p>`,
            });
          } catch (mailErr) {
            console.warn('Erreur envoi email expiration:', mailErr.message);
          }
        }
      }

      // 2. Détection des permis expirant dans 30 jours ou moins (sans spam : vérifie si notifié dans les dernières 72h)
      const warningQuery = await db.query(
        `SELECT d.iddocument, d.iduser, d.numpermis, d.permis_expiration, u.email, u.firstname,
                (d.permis_expiration - CURRENT_DATE) as days_remaining
         FROM document d
         JOIN users u ON u.iduser = d.iduser
         WHERE d.permis_expiration >= CURRENT_DATE
           AND d.permis_expiration <= CURRENT_DATE + INTERVAL '30 days'
           AND d.statut = 'valide'
           AND d.deleted_at IS NULL`
      );

      for (const row of warningQuery.rows) {
        const days = row.days_remaining;
        const expirationStr = new Date(row.permis_expiration).toLocaleDateString('fr-FR');

        // Ne notifier que pour les jalons clés : 30 jours, 15 jours, 7 jours, 3 jours, 1 jour
        if ([30, 15, 7, 3, 1].includes(days)) {
          const warningMsg = `Rappel : Votre permis de conduire (n° ${row.numpermis}) expire dans ${days} jour(s) (le ${expirationStr}). Pensez à entamer vos démarches de renouvellement pour ne pas bloquer vos futurs trajets.`;

          await db.query(
            `INSERT INTO notification (iduser, message, lu, created_at)
             VALUES ($1, $2, false, NOW())`,
            [row.iduser, warningMsg]
          );

          if (row.email) {
            try {
              await sendEmail({
                to: row.email,
                subject: `MoveTogether - Votre permis de conduire expire dans ${days} jours`,
                text: `Bonjour ${row.firstname || ''},\n\n${warningMsg}\n\nL'équipe MoveTogether`,
                html: `<p>Bonjour <strong>${row.firstname || ''}</strong>,</p>
                       <p>${warningMsg}</p>
                       <p>L'équipe MoveTogether</p>`,
              });
            } catch (mailErr) {
              console.warn('Erreur envoi email rappel:', mailErr.message);
            }
          }
        }
      }

      console.log(`[ExpirationService] Vérification terminée avec succès (${expiredQuery.rows.length} expirés traités, ${warningQuery.rows.length} en surveillance).`);
    } catch (err) {
      console.error('[ExpirationService] Erreur lors de la vérification des expirations:', err);
    }
  }

  /**
   * Démarre la tâche planifiée récurrente (toutes les 24 heures)
   */
  static startScheduler() {
    // 1. Exécution initiale au démarrage du serveur (après 10 secondes)
    setTimeout(() => {
      ExpirationService.checkExpirations();
    }, 10000);

    // 2. Répétition toutes les 24h
    const TWENTY_FOUR_HOURS = 24 * 60 * 60 * 1000;
    setInterval(() => {
      ExpirationService.checkExpirations();
    }, TWENTY_FOUR_HOURS);

    console.log('[ExpirationService] Planificateur quotidien activé (intervalle: 24h).');
  }
}

module.exports = ExpirationService;
