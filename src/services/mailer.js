const nodemailer = require('nodemailer');

const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || 'smtp.gmail.com',
  port: process.env.SMTP_PORT || 587,
  secure: false,
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS, // mot de passe d'application Gmail
  },
});

async function sendMagicLinkEmail(toEmail, magicLink) {
  const mailOptions = {
    from: '"MoveTogether" <no-reply@movetogether.bj>',
    to: toEmail,
    subject: 'Votre lien de connexion MoveTogether',
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
        <h2 style="color: #1D63ED;">Connexion à MoveTogether</h2>
        <p>Bonjour,</p>
        <p>Cliquez sur le bouton ci-dessous pour vous connecter sans mot de passe à votre compte :</p>
        <p style="margin: 30px 0;">
          <a href="${magicLink}" 
             style="background-color: #1D63ED; color: white; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">
            Me connecter à MoveTogether
          </a>
        </p>
        <p style="color: #666; font-size: 13px;">Ce lien est à usage unique et expirera dans 15 minutes.</p>
        <p style="color: #999; font-size: 11px;">Si vous n'avez pas demandé ce lien, vous pouvez ignorer cet e-mail.</p>
      </div>
    `,
  };

  return transporter.sendMail(mailOptions);
}

module.exports = { sendMagicLinkEmail };