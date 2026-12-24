const mongoose = require('mongoose');

async function connectDB() {
  const mongoUri = process.env.MONGODB_URI;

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
