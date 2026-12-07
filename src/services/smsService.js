const crypto = require('crypto');
const db = require('../config/database');

/**
 * Service de gestion des SMS & Codes OTP de vérification de numéro de téléphone
 */
class SmsService {
  /**
   * Nettoie et standardise le format d'un numéro de téléphone
   */
  static cleanPhoneNumber(phone) {
    if (!phone) return '';
    // Retirer les espaces, tirets et parenthèses
    let cleaned = phone.toString().replace(/[\s\-\(\)\.]/g, '');
    // Si le numéro commence par 00, remplacer par +
    if (cleaned.startsWith('00')) {
      cleaned = '+' + cleaned.slice(2);
    }
    return cleaned;
  }

  /**
   * Génère un code OTP aléatoire à 6 chiffres
   */
  static generateOtpCode() {
    return crypto.randomInt(100000, 999999).toString();
  }

  /**
   * Envoie un code OTP par SMS (avec persistance en base de données)
   */
  static async sendOtp({ phonenumber, iduser = null }) {
    const cleanPhone = this.cleanPhoneNumber(phonenumber);
    if (!cleanPhone || cleanPhone.length < 8) {
      throw new Error('Numéro de téléphone invalide (au moins 8 chiffres requis).');
    }

    const otpCode = this.generateOtpCode();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

    // Invalider les anciens codes non vérifiés pour ce numéro
    await db.query(
      'UPDATE phone_verifications SET verified = true WHERE phonenumber = $1 AND verified = false',
      [cleanPhone]
    );

    // Enregistrer le nouveau code OTP
    await db.query(
      `INSERT INTO phone_verifications (iduser, phonenumber, otp_code, expires_at, verified)
       VALUES ($1, $2, $3, $4, false)`,
      [iduser, cleanPhone, otpCode, expiresAt]
    );

    // Simulation d'envoi SMS ou passerelle SMS en production
    console.log(`\n======================================================`);
    console.log(`📱 [SMS OTP GATEWAY] Code pour [${cleanPhone}] : ${otpCode}`);
    console.log(`⏰ Expire à : ${expiresAt.toLocaleTimeString('fr-FR')}`);
    console.log(`======================================================\n`);

    return {
      success: true,
      message: `Code de vérification envoyé avec succès au ${cleanPhone}.`,
      phonenumber: cleanPhone,
      otpCode, // Renvoyé pour faciliter les démonstrations & tests
      expiresInMinutes: 10,
    };
  }

  /**
   * Vérifie un code OTP saisi par l'utilisateur
   */
  static async verifyOtp({ phonenumber, code, iduser = null }) {
    const cleanPhone = this.cleanPhoneNumber(phonenumber);
    const cleanCode = (code || '').toString().trim();

    if (!cleanPhone || !cleanCode) {
      return { success: false, error: 'Numéro de téléphone et code OTP requis.' };
    }

    const result = await db.query(
      `SELECT * FROM phone_verifications
       WHERE phonenumber = $1 
         AND otp_code = $2 
         AND verified = false 
         AND expires_at > now()
       ORDER BY created_at DESC 
       LIMIT 1`,
      [cleanPhone, cleanCode]
    );

    if (result.rows.length === 0) {
      return {
        success: false,
        error: 'Code de vérification incorrect ou expiré. Veuillez demander un nouveau code.',
      };
    }

    const verificationRecord = result.rows[0];

    // Marquer l'OTP comme vérifié
    await db.query(
      'UPDATE phone_verifications SET verified = true WHERE id = $1',
      [verificationRecord.id]
    );

    // Si un utilisateur est connecté, associer et confirmer le numéro dans 'users'
    const targetUserId = iduser || verificationRecord.iduser;
    if (targetUserId) {
      await db.query(
        `UPDATE users
         SET phonenumber = $1,
             phone_confirmed_at = now(),
             updated_at = now()
         WHERE iduser = $2`,
        [cleanPhone, targetUserId]
      );
    }

    return {
      success: true,
      message: 'Numéro de téléphone vérifié avec succès.',
      phonenumber: cleanPhone,
      verifiedAt: new Date().toISOString(),
    };
  }

  /**
   * Envoie un SMS transactionnel de notification (Module 8.3)
   */
  static async sendNotificationSms({ phonenumber, message }) {
    const cleanPhone = this.cleanPhoneNumber(phonenumber);
    if (!cleanPhone || cleanPhone.length < 8) {
      return { success: false, skipped: true };
    }

    console.log(`📱 [SMS NOTIF] -> ${cleanPhone} : ${message}`);
    return { success: true, phonenumber: cleanPhone };
  }
}

module.exports = SmsService;
