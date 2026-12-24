const fs = require('fs');
const mongoose = require('mongoose');

function resolveMongoUri() {
  if (process.env.MONGODB_URI) {
    return process.env.MONGODB_URI.trim();
  }

  // Fallback for Render Secret File mount (e.g. /etc/secrets/MONGODB_URI)
  const secretPaths = ['/etc/secrets/MONGODB_URI', 'MONGODB_URI'];
  for (const filePath of secretPaths) {
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, 'utf8').trim();
      const cleaned = raw.replace(/^MONGODB_URI\s*=\s*/, '').trim();
      if (cleaned) return cleaned;
    }
  }

  return '';
}

async function connectDB() {
  const mongoUri = resolveMongoUri();

  if (!mongoUri) {
    throw new Error('MONGODB_URI is missing. Check atlas-credentials-cadibal.env.');
  }

  const dbName = process.env.MONGODB_DB_NAME || 'cadibal_teams';

  await mongoose.connect(mongoUri, {
    dbName,
    serverSelectionTimeoutMS: 10000,
  });

  console.log(`MongoDB Atlas connected (db: ${mongoose.connection.name})`);
  return mongoose.connection;
}

module.exports = { connectDB };
