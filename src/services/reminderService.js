const db = require('../config/database');
const NotificationService = require('./notificationService');

class ReminderService {
  /**
   * 8.5 : Envoie un rappel 2h avant le départ aux conducteurs et passagers confirmés
   */
  static async checkUpcomingRideReminders() {
    try {
      const ridesRes = await db.query(
        `SELECT t.idtrajet, t.datedepart, t.heuredepart, t.lieu_depart, t.lieu_arrivee,
                c.iduser AS driver_id
         FROM trajet t
         JOIN car c ON t.idcar = c.idcar
         WHERE t.deleted_at IS NULL
           AND t.statut = 'en attente'
           AND (t.datedepart + t.heuredepart) BETWEEN NOW() AND NOW() + INTERVAL '2 hours'`
      );

      for (const ride of ridesRes.rows) {
        const heure = String(ride.heuredepart).slice(0, 5);

        // 1. Rappel conducteur (sans doublon)
        const driverAlreadyNotified = await db.query(
          `SELECT 1 FROM notification
           WHERE iduser = $1 AND idtrajet = $2 AND type = 'rappel'
           LIMIT 1`,
          [ride.driver_id, ride.idtrajet]
        );

        if (driverAlreadyNotified.rows.length === 0) {
          await NotificationService.notifyUser({
            iduser: ride.driver_id,
            type: 'rappel',
            titre: 'Rappel de départ imminent',
            message: `Votre trajet ${ride.lieu_depart} → ${ride.lieu_arrivee} part bientôt (${ride.datedepart} à ${heure}). Pensez à vérifier les codes d'embarquement de vos passagers.`,
            lien: '/reservations',
            idtrajet: ride.idtrajet,
          });
        }

        // 2. Rappel passagers confirmés (sans doublon)
        const passengersRes = await db.query(
          `SELECT idres, iduser, code_embarquement
           FROM reservation
           WHERE idtrajet = $1 AND statut = 'confirmée' AND deleted_at IS NULL`,
          [ride.idtrajet]
        );

        for (const pax of passengersRes.rows) {
          const paxAlreadyNotified = await db.query(
            `SELECT 1 FROM notification
             WHERE iduser = $1 AND idtrajet = $2 AND type = 'rappel'
             LIMIT 1`,
            [pax.iduser, ride.idtrajet]
          );

          if (paxAlreadyNotified.rows.length === 0) {
            await NotificationService.notifyUser({
              iduser: pax.iduser,
              type: 'rappel',
              titre: 'Votre départ approche !',
              message: `Rappel : votre covoiturage ${ride.lieu_depart} → ${ride.lieu_arrivee} démarre à ${heure}. Gardez votre code d'embarquement prêt (${pax.code_embarquement || 'disponible dans Mes réservations'}).`,
              lien: '/reservations',
              idtrajet: ride.idtrajet,
              idres: pax.idres,
            });
          }
        }
      }
    } catch (err) {
      console.error('[ReminderService] Erreur rappels avant départ:', err.message);
    }
  }

  /**
   * 8.5 : Relance d'avis après un trajet terminé (ou passé depuis plus d'1h)
   */
  static async checkReviewReminders() {
    try {
      const completedRes = await db.query(
        `SELECT r.idres, r.iduser, r.idtrajet, t.lieu_depart, t.lieu_arrivee
         FROM reservation r
         JOIN trajet t ON r.idtrajet = t.idtrajet
         WHERE r.deleted_at IS NULL
           AND (
             r.statut = 'terminée'
             OR (r.statut = 'confirmée' AND (t.datedepart + t.heuredepart) < NOW() - INTERVAL '1 hour')
           )
           AND (t.datedepart + t.heuredepart) > NOW() - INTERVAL '7 days'
           AND NOT EXISTS (
             SELECT 1 FROM opinion o
             WHERE o.idtrajet = r.idtrajet AND o.idevaluateur = r.iduser AND o.deleted_at IS NULL
           )
           AND NOT EXISTS (
             SELECT 1 FROM notification n
             WHERE n.iduser = r.iduser AND n.idres = r.idres AND n.type = 'avis'
           )`
      );

      for (const row of completedRes.rows) {
        await NotificationService.notifyUser({
          iduser: row.iduser,
          type: 'avis',
          titre: 'Comment s’est passé votre trajet ?',
          message: `Votre trajet ${row.lieu_depart} → ${row.lieu_arrivee} est terminé. Partagez votre avis pour aider la communauté MoveTogether !`,
          lien: '/reservations',
          idtrajet: row.idtrajet,
          idres: row.idres,
        });
      }
    } catch (err) {
      console.error('[ReminderService] Erreur relances avis:', err.message);
    }
  }

  static async runAll() {
    await Promise.all([
      ReminderService.checkUpcomingRideReminders(),
      ReminderService.checkReviewReminders(),
    ]);
  }

  /**
   * Démarre le planificateur automatique toutes les 15 minutes
   */
  static startScheduler() {
    setTimeout(() => {
      ReminderService.runAll();
    }, 15000);

    const FIFTEEN_MINUTES = 15 * 60 * 1000;
    setInterval(() => {
      ReminderService.runAll();
    }, FIFTEEN_MINUTES);

    console.log('[ReminderService] Planificateur de rappels activé (intervalle: 15 min).');
  }
}

module.exports = ReminderService;
