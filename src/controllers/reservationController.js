const LoyaltyService = require('../services/loyaltyService');
const crypto = require('crypto');
const db = require('../config/database');
const NotificationService = require('../services/notificationService');

// Génère un code court et unique du type MT-8F3K2A
function generateBoardingCode() {
  return 'MT-' + crypto.randomBytes(3).toString('hex').toUpperCase();
}

// Calcule la politique d'annulation (Sous-module 6.7)
// Gratuit si annulation >= 2h avant le départ, sinon pénalité de 50%
function computeCancellationPolicy(datedepart, heuredepart, totalamount) {
  const departureDate = new Date(`${datedepart}T${heuredepart}`);
  const hoursBeforeDeparture = (departureDate.getTime() - Date.now()) / (1000 * 60 * 60);

  if (Number.isNaN(hoursBeforeDeparture) || hoursBeforeDeparture >= 2) {
    return {
      freeCancellation: true,
      penaltyPercent: 0,
      penaltyAmount: 0,
      refundAmount: Number(totalamount),
      hoursBeforeDeparture: Math.max(0, Math.round(hoursBeforeDeparture * 10) / 10),
    };
  }

  const penaltyAmount = Math.round(Number(totalamount) * 0.5);
  return {
    freeCancellation: false,
    penaltyPercent: 50,
    penaltyAmount,
    refundAmount: Number(totalamount) - penaltyAmount,
    hoursBeforeDeparture: Math.max(0, Math.round(hoursBeforeDeparture * 10) / 10),
  };
}

/**
 * 6.1 & 6.2 : Créer une réservation avec transaction SQL anti-surréservation
 * POST /api/reservations
 */
async function createReservation(req, res) {
  const iduser = req.user.iduser;
  const idtrajet = parseInt(req.body.idtrajet, 10);
  const placesres = parseInt(req.body.placesres, 10) || 1;

  if (!idtrajet || placesres < 1) {
    return res.status(400).json({ error: 'Trajet ou nombre de places invalide.' });
  }

  const client = await db.getClient();

  try {
    await client.query('BEGIN');

    // Verrouiller la ligne du trajet pour éviter deux réservations simultanées sur la dernière place
    const trajetRes = await client.query(
      `SELECT t.*, c.iduser AS driver_id
       FROM trajet t
       JOIN car c ON t.idcar = c.idcar
       WHERE t.idtrajet = $1 AND t.deleted_at IS NULL
       FOR UPDATE OF t`,
      [idtrajet]
    );

    if (trajetRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Trajet introuvable.' });
    }

    const trajet = trajetRes.rows[0];

    if (trajet.statut !== 'en attente') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: "Ce trajet n'est plus ouvert aux réservations." });
    }

    if (Number(trajet.driver_id) === Number(iduser)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Vous ne pouvez pas réserver votre propre trajet.' });
    }

    const departureDate = new Date(`${trajet.datedepart}T${trajet.heuredepart}`);
    if (departureDate <= new Date()) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'La date et l’heure de départ sont déjà passées.' });
    }

    // Empêcher les doublons actifs du même passager sur le même trajet
    const existingRes = await client.query(
      `SELECT idres FROM reservation
       WHERE idtrajet = $1 AND iduser = $2
         AND statut IN ('en_attente', 'confirmée')
         AND deleted_at IS NULL`,
      [idtrajet, iduser]
    );

    if (existingRes.rows.length > 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: 'Vous avez déjà une réservation active sur ce trajet. Modifiez vos places existantes si besoin.',
      });
    }

    // Contrôle strict des places disponibles (Sous-module 6.2)
    if (trajet.placesdispo < placesres) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: `Places insuffisantes. Il ne reste que ${trajet.placesdispo} place(s) disponible(s).`,
      });
    }

    // Décrémenter les places disponibles dans la transaction
    await client.query(
      `UPDATE trajet
       SET placesdispo = placesdispo - $1, updated_at = NOW()
       WHERE idtrajet = $2`,
      [placesres, idtrajet]
    );

        // 6.5 : Validation automatique ou manuelle selon le trajet
    const isAuto = trajet.mode_validation !== 'manuel';
    const statut = isAuto ? 'confirmée' : 'en_attente';
    const codeEmbarquement = isAuto ? generateBoardingCode() : null;
    const originalAmount = Number(trajet.price) * placesres;

    // 14.3 : Application optionnelle d'un code promo
    let idpromo = null;
    let discountAmount = 0;
    let totalamount = originalAmount;

    if (req.body.promoCode) {
      const promoCheck = await LoyaltyService.validateAndComputePromo({
        code: req.body.promoCode,
        iduser,
        amount: originalAmount,
        dbClient: client,
        lock: true,
      });

      if (!promoCheck.valid) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: promoCheck.error });
      }

      idpromo = promoCheck.promo.idpromo;
      discountAmount = promoCheck.discountAmount;
      totalamount = promoCheck.finalAmount;

      await client.query(
        'UPDATE promo_codes SET uses_count = uses_count + 1, updated_at = NOW() WHERE idpromo = $1',
        [idpromo]
      );
    }

    const insertRes = await client.query(
      `INSERT INTO reservation
        (idtrajet, iduser, dateres, placesres, totalamount, original_amount, discount_amount, idpromo, statut, code_embarquement)
       VALUES ($1, $2, NOW(), $3, $4, $5, $6, $7, $8, $9)
       RETURNING *`,
      [idtrajet, iduser, placesres, totalamount, originalAmount, discountAmount, idpromo, statut, codeEmbarquement]
    );

    if (idpromo) {
      await client.query(
        'INSERT INTO promo_usages (idpromo, iduser, idres, discount_applied) VALUES ($1, $2, $3, $4)',
        [idpromo, iduser, insertRes.rows[0].idres, discountAmount]
      );
    }

    await client.query('COMMIT');

    // Module 8.2 : Notifier le conducteur dès qu'une réservation ou demande est créée
    NotificationService.notifyUser({
      iduser: trajet.driver_id,
      type: 'reservation',
      titre: isAuto ? 'Nouvelle réservation confirmée' : 'Nouvelle demande de réservation',
      message: `Un passager a réservé ${placesres} place(s) pour ${trajet.lieu_depart} → ${trajet.lieu_arrivee} (${trajet.datedepart}).`,
      lien: '/reservations',
      idtrajet,
      idres: insertRes.rows[0].idres,
    });

    // 14.2 & 14.4 : Points + validation parrainage si confirmée automatiquement
    if (isAuto) {
      await LoyaltyService.awardPoints({
        iduser,
        points: 10,
        actionType: 'reservation_confirmee',
        description: `Réservation ${trajet.lieu_depart} → ${trajet.lieu_arrivee}`,
        idres: insertRes.rows[0].idres,
      });
      await LoyaltyService.completeReferralIfEligible(iduser, insertRes.rows[0].idres);
    }

    if (isAuto) {
      NotificationService.notifyUser({
        iduser,
        type: 'reservation',
        titre: 'Réservation confirmée !',
        message: `Votre place pour ${trajet.lieu_depart} → ${trajet.lieu_arrivee} (${trajet.datedepart}) est confirmée. Code d'embarquement : ${codeEmbarquement}.`,
        lien: '/reservations',
        idtrajet,
        idres: insertRes.rows[0].idres,
      });
    }

    return res.status(201).json({
      success: true,
      message: isAuto
        ? 'Réservation confirmée immédiatement !'
        : 'Demande envoyée au conducteur. En attente de validation.',
      reservation: insertRes.rows[0],
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Erreur createReservation:', err);
    return res.status(500).json({ error: 'Erreur lors de la création de la réservation.' });
  } finally {
    client.release();
  }
}

/**
 * 6.4 : Historique des réservations du passager connecté
 * GET /api/reservations/me
 */
async function getMyReservations(req, res) {
  const iduser = req.user.iduser;
  const { statut } = req.query;

  try {
    const params = [iduser];
    let statutFilter = '';
    if (statut) {
      params.push(statut);
      statutFilter = `AND r.statut = $${params.length}`;
    }

    const { rows } = await db.query(
      `SELECT r.*,
              t.datedepart, t.heuredepart, t.price AS unit_price,
              t.lieu_depart, t.lieu_arrivee, t.statut AS trajet_statut, t.mode_validation,
              c.mark AS car_mark, c.model AS car_model, c.color AS car_color, c.registrationnumber,
              u.iduser AS driver_id, u.firstname AS driver_firstname, u.lastname AS driver_lastname,
              u."photoIdentite" AS driver_photo,
              CASE WHEN r.statut = 'confirmée' THEN u.phonenumber ELSE NULL END AS driver_phone
       FROM reservation r
       JOIN trajet t ON r.idtrajet = t.idtrajet
       JOIN car c ON t.idcar = c.idcar
       JOIN users u ON c.iduser = u.iduser
       WHERE r.iduser = $1 AND r.deleted_at IS NULL ${statutFilter}
       ORDER BY t.datedepart DESC, t.heuredepart DESC`,
      params
    );

    return res.json({ success: true, reservations: rows });
  } catch (err) {
    console.error('Erreur getMyReservations:', err);
    return res.status(500).json({ error: 'Erreur lors de la récupération de vos réservations.' });
  }
}

/**
 * 6.4 & 6.5 : Liste des réservations reçues par le conducteur connecté
 * GET /api/reservations/driver
 */
async function getDriverReservations(req, res) {
  const driverId = req.user.iduser;
  const { idtrajet } = req.query;

  try {
    const params = [driverId];
    let trajetFilter = '';
    if (idtrajet) {
      params.push(parseInt(idtrajet, 10));
      trajetFilter = `AND t.idtrajet = $${params.length}`;
    }

    const { rows } = await db.query(
      `SELECT r.*,
              t.datedepart, t.heuredepart, t.lieu_depart, t.lieu_arrivee, t.placesdispo,
              u.firstname AS passenger_firstname, u.lastname AS passenger_lastname,
              u."photoIdentite" AS passenger_photo,
              CASE WHEN r.statut = 'confirmée' THEN u.phonenumber ELSE NULL END AS passenger_phone
       FROM reservation r
       JOIN trajet t ON r.idtrajet = t.idtrajet
       JOIN car c ON t.idcar = c.idcar
       JOIN users u ON r.iduser = u.iduser
       WHERE c.iduser = $1 AND r.deleted_at IS NULL ${trajetFilter}
       ORDER BY r.created_at DESC`,
      params
    );

    return res.json({ success: true, reservations: rows });
  } catch (err) {
    console.error('Erreur getDriverReservations:', err);
    return res.status(500).json({ error: 'Erreur lors de la récupération des demandes conducteur.' });
  }
}

/**
 * 6.3 : Modifier le nombre de places d'une réservation existante
 * PATCH /api/reservations/:id
 */
async function updateReservationPlaces(req, res) {
  const iduser = req.user.iduser;
  const idres = parseInt(req.params.id, 10);
  const newPlaces = parseInt(req.body.placesres, 10);

  if (!idres || !newPlaces || newPlaces < 1) {
    return res.status(400).json({ error: 'Nombre de places invalide.' });
  }

  const client = await db.getClient();

  try {
    await client.query('BEGIN');

    const currentRes = await client.query(
      `SELECT r.*, t.placesdispo, t.price, t.datedepart, t.heuredepart,
              t.lieu_depart, t.lieu_arrivee, c.iduser AS driver_id
       FROM reservation r
       JOIN trajet t ON r.idtrajet = t.idtrajet
       JOIN car c ON t.idcar = c.idcar
       WHERE r.idres = $1 AND r.iduser = $2 AND r.deleted_at IS NULL
       FOR UPDATE OF r, t`,
      [idres, iduser]
    );

    if (currentRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Réservation introuvable.' });
    }

    const resData = currentRes.rows[0];
    if (!['en_attente', 'confirmée'].includes(resData.statut)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Impossible de modifier une réservation annulée ou terminée.' });
    }

    const diff = newPlaces - resData.placesres;
    if (diff > 0 && resData.placesdispo < diff) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: `Impossible d'ajouter ${diff} place(s). Restant : ${resData.placesdispo}.`,
      });
    }

    await client.query(
      `UPDATE trajet SET placesdispo = placesdispo - $1, updated_at = NOW() WHERE idtrajet = $2`,
      [diff, resData.idtrajet]
    );

    const newTotal = Number(resData.price) * newPlaces;
    const updated = await client.query(
      `UPDATE reservation
       SET placesres = $1, totalamount = $2, updated_at = NOW()
       WHERE idres = $3
       RETURNING *`,
      [newPlaces, newTotal, idres]
    );

    await client.query('COMMIT');

    NotificationService.notifyUser({
      iduser: resData.driver_id,
      type: 'reservation',
      titre: 'Places modifiées',
      message: `Un passager a ajusté sa réservation pour ${resData.lieu_depart} → ${resData.lieu_arrivee} (${newPlaces} place(s)).`,
      lien: '/reservations',
      idtrajet: resData.idtrajet,
      idres,
    });

    return res.json({ success: true, reservation: updated.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Erreur updateReservationPlaces:', err);
    return res.status(500).json({ error: 'Erreur lors de la modification de la réservation.' });
  } finally {
    client.release();
  }
}

/**
 * 6.5 : Validation par le conducteur (Accepter ou Refuser une demande en_attente)
 * PATCH /api/reservations/:id/status
 */
async function reviewReservation(req, res) {
  const driverId = req.user.iduser;
  const idres = parseInt(req.params.id, 10);
  const { action, raison } = req.body; // action: 'accepter' | 'refuser'

  if (!['accepter', 'refuser'].includes(action)) {
    return res.status(400).json({ error: "Action invalide. Utilisez 'accepter' ou 'refuser'." });
  }

  const client = await db.getClient();

  try {
    await client.query('BEGIN');

    const resQuery = await client.query(
      `SELECT r.*, t.lieu_depart, t.lieu_arrivee, t.datedepart, c.iduser AS driver_id
       FROM reservation r
       JOIN trajet t ON r.idtrajet = t.idtrajet
       JOIN car c ON t.idcar = c.idcar
       WHERE r.idres = $1 AND r.deleted_at IS NULL
       FOR UPDATE OF r`,
      [idres]
    );

    if (resQuery.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Réservation introuvable.' });
    }

    const resData = resQuery.rows[0];
    if (Number(resData.driver_id) !== Number(driverId)) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'Accès refusé : vous n’êtes pas le conducteur de ce trajet.' });
    }

    if (resData.statut !== 'en_attente') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: `Cette demande a déjà le statut "${resData.statut}".` });
    }

    if (action === 'accepter') {
      const code = generateBoardingCode();
      const updated = await client.query(
        `UPDATE reservation
         SET statut = 'confirmée', code_embarquement = $1, updated_at = NOW()
         WHERE idres = $2
         RETURNING *`,
        [code, idres]
      );

      await client.query('COMMIT');

      await LoyaltyService.awardPoints({
        iduser: resData.iduser,
        points: 10,
        actionType: 'reservation_confirmee',
        description: `Réservation acceptée : ${resData.lieu_depart} → ${resData.lieu_arrivee}`,
        idres,
      });
      await LoyaltyService.completeReferralIfEligible(resData.iduser, idres);

      NotificationService.notifyUser({
        iduser: resData.iduser,
        type: 'reservation',
        titre: 'Demande de réservation acceptée',
        message: `Bonne nouvelle ! Votre trajet ${resData.lieu_depart} → ${resData.lieu_arrivee} (${resData.datedepart}) est confirmé. Code d'embarquement : ${code}.`,
        lien: '/reservations',
        idtrajet: resData.idtrajet,
        idres,
      });

      return res.json({
        success: true,
        message: 'Réservation acceptée et code d’embarquement généré.',
        reservation: updated.rows[0],
      });
    }

    // Si refus : restituer les places sur le trajet
    await client.query(
      `UPDATE trajet SET placesdispo = placesdispo + $1, updated_at = NOW() WHERE idtrajet = $2`,
      [resData.placesres, resData.idtrajet]
    );

    const updated = await client.query(
      `UPDATE reservation
       SET statut = 'refusée',
           dateannulation = NOW(),
           auteurannulation = 'Conducteur',
           raisonannulation = $1,
           updated_at = NOW()
       WHERE idres = $2
       RETURNING *`,
      [raison || 'Demande refusée par le conducteur.', idres]
    );

    await client.query('COMMIT');

    NotificationService.notifyUser({
      iduser: resData.iduser,
      type: 'annulation',
      titre: 'Demande de réservation refusée',
      message: `Votre demande pour ${resData.lieu_depart} → ${resData.lieu_arrivee} a été refusée par le conducteur.`,
      lien: '/reservations',
      idtrajet: resData.idtrajet,
      idres,
    });

    return res.json({
      success: true,
      message: 'Demande refusée et places remises en disponibilité.',
      reservation: updated.rows[0],
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Erreur reviewReservation:', err);
    return res.status(500).json({ error: 'Erreur lors de la validation de la réservation.' });
  } finally {
    client.release();
  }
}

/**
 * 6.3 & 6.7 : Annuler une réservation avec application de la politique d'annulation
 * POST /api/reservations/:id/cancel
 */
async function cancelReservation(req, res) {
  const iduser = req.user.iduser;
  const idres = parseInt(req.params.id, 10);
  const { raison } = req.body || {};

  const client = await db.getClient();

  try {
    await client.query('BEGIN');

    const resQuery = await client.query(
      `SELECT r.*, t.datedepart, t.heuredepart, t.lieu_depart, t.lieu_arrivee, c.iduser AS driver_id
       FROM reservation r
       JOIN trajet t ON r.idtrajet = t.idtrajet
       JOIN car c ON t.idcar = c.idcar
       WHERE r.idres = $1 AND r.deleted_at IS NULL
       FOR UPDATE OF r, t`,
      [idres]
    );

    if (resQuery.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Réservation introuvable.' });
    }

    const resData = resQuery.rows[0];
    const isPassenger = Number(resData.iduser) === Number(iduser);
    const isDriver = Number(resData.driver_id) === Number(iduser);

    if (!isPassenger && !isDriver) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: "Vous n'êtes pas autorisé à annuler cette réservation." });
    }

    if (!['en_attente', 'confirmée'].includes(resData.statut)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: `Impossible d'annuler une réservation au statut "${resData.statut}".` });
    }

    // Calcul de la politique d'annulation (Sous-module 6.7)
    const policy = isDriver
      ? { freeCancellation: true, penaltyPercent: 0, penaltyAmount: 0, refundAmount: Number(resData.totalamount) }
      : computeCancellationPolicy(resData.datedepart, resData.heuredepart, resData.totalamount);

    // Restituer les places disponibles sur le trajet
    await client.query(
      `UPDATE trajet SET placesdispo = placesdispo + $1, updated_at = NOW() WHERE idtrajet = $2`,
      [resData.placesres, resData.idtrajet]
    );

    const auteur = isDriver ? 'Conducteur' : 'Passager';
    const updated = await client.query(
      `UPDATE reservation
       SET statut = 'annulée',
           dateannulation = NOW(),
           auteurannulation = $1,
           raisonannulation = $2,
           updated_at = NOW()
       WHERE idres = $3
       RETURNING *`,
      [auteur, raison || `Annulée par le ${auteur.toLowerCase()}`, idres]
    );

    await client.query('COMMIT');

    const notifiedUserId = isDriver ? resData.iduser : resData.driver_id;
    NotificationService.notifyUser({
      iduser: notifiedUserId,
      type: 'annulation',
      titre: 'Réservation annulée',
      message: `La réservation (${resData.placesres} place(s)) pour ${resData.lieu_depart} → ${resData.lieu_arrivee} a été annulée par le ${auteur.toLowerCase()}.`,
      lien: '/reservations',
      idtrajet: resData.idtrajet,
      idres,
    });

    return res.json({
      success: true,
      message: 'Réservation annulée et places libérées.',
      reservation: updated.rows[0],
      cancellationPolicy: policy,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Erreur cancelReservation:', err);
    return res.status(500).json({ error: "Erreur lors de l'annulation de la réservation." });
  } finally {
    client.release();
  }
}

/**
 * 6.6 : Vérification du code d'embarquement / QR Code par le conducteur à la montée
 * POST /api/reservations/:id/verify-boarding
 */
async function verifyBoardingCode(req, res) {
  const driverId = req.user.iduser;
  const idres = parseInt(req.params.id, 10);
  const submittedCode = String(req.body.code || '').trim().toUpperCase();

  if (!submittedCode) {
    return res.status(400).json({ error: "Veuillez saisir ou scanner le code d'embarquement." });
  }

  try {
    const resQuery = await db.query(
      `SELECT r.*, t.lieu_depart, t.lieu_arrivee, c.iduser AS driver_id
       FROM reservation r
       JOIN trajet t ON r.idtrajet = t.idtrajet
       JOIN car c ON t.idcar = c.idcar
       WHERE r.idres = $1 AND r.deleted_at IS NULL`,
      [idres]
    );

    if (resQuery.rows.length === 0) {
      return res.status(404).json({ error: 'Réservation introuvable.' });
    }

    const resData = resQuery.rows[0];
    if (Number(resData.driver_id) !== Number(driverId)) {
      return res.status(403).json({ error: 'Accès refusé : vous n’êtes pas le conducteur de ce trajet.' });
    }

    if (resData.statut !== 'confirmée') {
      return res.status(400).json({ error: 'Seule une réservation confirmée peut être embarquée.' });
    }

    if (resData.embarque_le) {
      return res.status(409).json({ error: 'Ce passager a déjà validé son embarquement.' });
    }

    if (resData.code_embarquement !== submittedCode) {
      return res.status(400).json({ error: "Code d'embarquement incorrect." });
    }

    const updated = await db.query(
      `UPDATE reservation
       SET embarque_le = NOW(), statut = 'terminée', updated_at = NOW()
       WHERE idres = $1
       RETURNING *`,
      [idres]
    );
    
        await Promise.all([
      LoyaltyService.awardPoints({
        iduser: resData.iduser,
        points: 25,
        actionType: 'trajet_effectue',
        description: `Trajet effectué : ${resData.lieu_depart} → ${resData.lieu_arrivee}`,
        idres,
      }),
      LoyaltyService.awardPoints({
        iduser: driverId,
        points: 25,
        actionType: 'conduite_effectuee',
        description: `Passager transporté : ${resData.lieu_depart} → ${resData.lieu_arrivee}`,
        idres,
      }),
      LoyaltyService.completeReferralIfEligible(resData.iduser, idres),
    ]);

    NotificationService.notifyUser({
      iduser: resData.iduser,
      type: 'reservation',
      titre: 'Embarquement validé',
      message: `Bon voyage ! Votre embarquement pour ${resData.lieu_depart} → ${resData.lieu_arrivee} a été confirmé par le conducteur.`,
      lien: '/reservations',
      idtrajet: resData.idtrajet,
      idres,
    });

    return res.json({
      success: true,
      message: 'Embarquement validé avec succès !',
      reservation: updated.rows[0],
    });
  } catch (err) {
    console.error('Erreur verifyBoardingCode:', err);
    return res.status(500).json({ error: "Erreur lors de la vérification du code d'embarquement." });
  }
}

module.exports = {
  createReservation,
  getMyReservations,
  getDriverReservations,
  updateReservationPlaces,
  reviewReservation,
  cancelReservation,
  verifyBoardingCode,
};