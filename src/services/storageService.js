require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');

const supabaseUrl = process.env.SUPABASE_PROJECT_URL;
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!supabaseUrl || !supabaseServiceKey) {
  console.warn('⚠️ Avertissement : SUPABASE_PROJECT_URL ou SUPABASE_SERVICE_ROLE_KEY manquant dans .env');
}

const supabase = createClient(supabaseUrl || '', supabaseServiceKey || '', {
  auth: {
    persistSession: false,
  },
});

class StorageService {
  /**
   * Téléverse un buffer de fichier vers un bucket Supabase Storage
   * @param {string} bucket - Nom du bucket ('documents' ou 'avatars')
   * @param {string} destinationPath - Chemin dans le bucket (ex: 'user_12/permis_12345.pdf')
   * @param {Buffer} fileBuffer - Contenu binaire du fichier
   * @param {string} mimeType - Type MIME (ex: 'application/pdf', 'image/jpeg')
   * @returns {Promise<{ path: string, publicUrl: string }>}
   */
  static async uploadFile(bucket, destinationPath, fileBuffer, mimeType) {
    const { data, error } = await supabase.storage
      .from(bucket)
      .upload(destinationPath, fileBuffer, {
        contentType: mimeType,
        upsert: true,
      });

    if (error) {
      console.error(`Erreur upload Supabase Storage [${bucket}]:`, error);
      throw new Error(`Échec du téléversement vers Supabase Storage: ${error.message}`);
    }

    const { data: publicUrlData } = supabase.storage
      .from(bucket)
      .getPublicUrl(destinationPath);

    return {
      path: data.path,
      publicUrl: publicUrlData.publicUrl,
    };
  }

  /**
   * Supprime un fichier du bucket
   */
  static async deleteFile(bucket, filePath) {
    if (!filePath) return;
    try {
      await supabase.storage.from(bucket).remove([filePath]);
    } catch (err) {
      console.warn(`Impossible de supprimer le fichier ${filePath} du bucket ${bucket}:`, err.message);
    }
  }

  /**
   * Récupère l'URL publique d'un fichier
   */
  static getPublicUrl(bucket, filePath) {
    if (!filePath) return null;
    if (filePath.startsWith('http://') || filePath.startsWith('https://')) {
      return filePath;
    }
    const { data } = supabase.storage.from(bucket).getPublicUrl(filePath);
    return data.publicUrl;
  }

  /**
   * Télécharge un fichier depuis un bucket Supabase Storage
   * @returns {Promise<Buffer>} Le contenu du fichier
   */
  static async downloadFile(bucket, filePath) {
    const { data, error } = await supabase.storage
      .from(bucket)
      .download(filePath);

    if (error) {
      console.error(`Erreur download Supabase Storage [${bucket}]:`, error);
      throw new Error(`Échec du téléchargement depuis Supabase Storage: ${error.message}`);
    }

    // data is a Blob; convert to Buffer
    const arrayBuffer = await data.arrayBuffer();
    return Buffer.from(arrayBuffer);
  }
}

module.exports = StorageService;
