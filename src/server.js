const express = require('express');
const cors = require('cors');
require('dotenv').config();
const db = require('./config/database');

const app = express();
const PORT = process.env.PORT || 5000;

app.use(cors());
app.use(express.json());

// Route de test de l'API et de la BDD
app.get('/', async (req, res) => {
  try {
    const result = await db.query('SELECT NOW()');
    res.json({ 
      message: "Bienvenue sur l'API de MoveTogether !", 
      dbTime: result.rows[0].now 
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Erreur de connexion à la base de données" });
  }
});

const trajetsRouter = require('./routes/trajets');
app.use('/trajets', trajetsRouter);
app.use('/api/trajets', trajetsRouter);

const lieuxRouter = require('./routes/lieux');
app.use('/lieux', lieuxRouter);
app.use('/api/lieux', lieuxRouter);

const authRouter = require('./routes/auth');
app.use('/auth', authRouter);
app.use('/api/auth', authRouter);

const documentsRouter = require('./routes/documents');
app.use('/documents', documentsRouter);
app.use('/api/documents', documentsRouter);

const reservationsRouter = require('./routes/reservations');
app.use('/reservations', reservationsRouter);
app.use('/api/reservations', reservationsRouter);

const communicationRouter = require('./routes/communication');
app.use('/communication', communicationRouter);
app.use('/api/communication', communicationRouter);

const loyaltyRouter = require('./routes/loyalty');
app.use('/loyalty', loyaltyRouter);
app.use('/api/loyalty', loyaltyRouter);

const ExpirationService = require('./services/expirationService');
const ReminderService = require('./services/reminderService');

app.listen(PORT, () => {
  console.log(`Serveur backend démarré sur le port ${PORT}`);
  // Démarrer la surveillance des expirations de permis (Module 4.5)
  ExpirationService.startScheduler();
  // Démarrer les rappels automatiques de trajets et relances d'avis (Module 8.5)
  ReminderService.startScheduler();
});