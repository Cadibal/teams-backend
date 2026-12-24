const path = require('path');
const dotenv = require('dotenv');

// Load optional local .env first, then Atlas credentials without overriding explicit env vars
dotenv.config({ path: path.resolve(__dirname, '..', '.env') });
dotenv.config({ path: path.resolve(__dirname, '..', 'atlas-credentials-cadibal.env') });

const http = require('http');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const { rateLimit } = require('express-rate-limit');
const mongoose = require('mongoose');

const { connectDB } = require('./config/db');
const { getFirebaseApp } = require('./config/firebase');
const { initSocket } = require('./config/socket');
const authRoutes = require('./routes/auth');
const organizationRoutes = require('./routes/organizations');
const workspaceRoutes = require('./routes/workspace');
const hrmRoutes = require('./routes/hrm');
const projectRoutes = require('./routes/projects');
const erpRoutes = require('./routes/erp');
const meetingRoutes = require('./routes/meetings');

const app = express();
const PORT = Number(process.env.PORT) || 5001;

// Required behind Render / reverse proxies so rate-limiter sees real client IPs
app.set('trust proxy', 1);

const defaultOrigins = ['http://localhost:5173', 'http://127.0.0.1:5173'];
const allowedOrigins = process.env.CLIENT_ORIGIN
  ? process.env.CLIENT_ORIGIN.split(',').map((origin) => origin.trim()).filter(Boolean)
  : defaultOrigins;

app.use(helmet());
app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error(`CORS blocked for origin: ${origin}`));
    },
    credentials: true,
  })
);
app.use(express.json({ limit: '1mb' }));

if (process.env.NODE_ENV !== 'production') {
  app.use(morgan('dev'));
}

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: process.env.NODE_ENV === 'production' ? 1000 : 5000,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.path === '/health',
  message: { error: 'Too many requests. Please try again later.' },
});

app.use('/api', apiLimiter);

app.get('/', (_req, res) => {
  return res.status(200).json({
    service: 'Cadibal Teams API',
    status: 'ok',
    health: '/api/health',
  });
});

app.get('/api/health', (_req, res) => {
  const isConnected = mongoose.connection.readyState === 1;
  return res.status(isConnected ? 200 : 503).json({
    status: isConnected ? 'ok' : 'degraded',
    database: isConnected ? 'connected' : 'disconnected',
    dbName: isConnected ? mongoose.connection.name : null,
    timestamp: new Date().toISOString(),
  });
});

app.use('/api/auth', authRoutes);
app.use('/api/organizations', organizationRoutes);
app.use('/api/workspace', workspaceRoutes);
app.use('/api/hrm', hrmRoutes);
app.use('/api/projects', projectRoutes);
app.use('/api/erp', erpRoutes);
app.use('/api/meetings', meetingRoutes);

app.use((_req, res) => {
  return res.status(404).json({ error: 'Route not found.' });
});

app.use((err, _req, res, _next) => {
  console.error('Unhandled server error:', err.message);
  if (err.message && err.message.startsWith('CORS blocked')) {
    return res.status(403).json({ error: err.message });
  }
  return res.status(500).json({ error: 'Internal server error.' });
});

async function startServer() {
  try {
    getFirebaseApp();
    console.log('Firebase Admin SDK initialized');

    await connectDB();

    const httpServer = http.createServer(app);
    initSocket(httpServer, allowedOrigins);

    httpServer.listen(PORT, () => {
      console.log(`Server + Socket.IO listening on http://localhost:${PORT}`);
    });
  } catch (error) {
    console.error('Failed to start server:', error.message);
    process.exit(1);
  }
}

startServer();

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Promise Rejection:', reason?.message || reason);
});
