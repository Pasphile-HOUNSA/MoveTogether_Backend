const crypto = require('crypto');

const RAW_KEY = process.env.ENCRYPTION_KEY || process.env.JWT_SECRET || 'movetogether_aes256_super_secret_encryption_key_2026';
// Dérivation d'une clé de 32 octets (256 bits)
const KEY = crypto.scryptSync(RAW_KEY, 'movetogether_salt_2026', 32);

/**
 * Service de chiffrement cryptographique symétrique AES-256-GCM
 * Utilisé pour protéger les données d'identité et sensibles (ex: numpiece) en base de données.
 */
class EncryptionService {
  /**
   * Chiffre une chaîne de caractères
   * Format produit : enc:<iv_hex>:<authTag_hex>:<ciphertext_hex>
   */
  static encrypt(plainText) {
    if (!plainText || typeof plainText !== 'string') return plainText;
    const cleanText = plainText.trim();
    if (!cleanText || cleanText.startsWith('enc:')) return cleanText;

    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', KEY, iv);

    let encrypted = cipher.update(cleanText, 'utf8', 'hex');
    encrypted += cipher.final('hex');

    const authTag = cipher.getAuthTag().toString('hex');
    return `enc:${iv.toString('hex')}:${authTag}:${encrypted}`;
  }

  /**
   * Déchiffre une chaîne chiffrée
   */
  static decrypt(cipherText) {
    if (!cipherText || typeof cipherText !== 'string' || !cipherText.startsWith('enc:')) {
      return cipherText;
    }

    try {
      const parts = cipherText.split(':');
      if (parts.length !== 4) return cipherText;

      const iv = Buffer.from(parts[1], 'hex');
      const authTag = Buffer.from(parts[2], 'hex');
      const encryptedHex = parts[3];

      const decipher = crypto.createDecipheriv('aes-256-gcm', KEY, iv);
      decipher.setAuthTag(authTag);

      let decrypted = decipher.update(encryptedHex, 'hex', 'utf8');
      decrypted += decipher.final('utf8');
      return decrypted;
    } catch (err) {
      console.error('Erreur lors du déchiffrement:', err.message);
      return cipherText;
    }
  }

  /**
   * Chiffre les champs sensibles d'un objet utilisateur avant insertion/mise à jour SQL
   */
  static encryptUserFields(userData) {
    if (!userData) return userData;
    const result = { ...userData };
    if (result.numpiece) {
      result.numpiece = this.encrypt(result.numpiece);
    }
    return result;
  }

  /**
   * Déchiffre les champs sensibles d'un enregistrement utilisateur issu de la BDD
   */
  static decryptUserFields(userRow) {
    if (!userRow) return userRow;
    const result = { ...userRow };
    if (result.numpiece) {
      result.numpiece = this.decrypt(result.numpiece);
    }
    return result;
  }
}

module.exports = EncryptionService;
