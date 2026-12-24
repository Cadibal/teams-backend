const { getFirebaseAuth } = require('../config/firebase');

async function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization || '';

  if (!authHeader.startsWith('Bearer ')) {
    return res.status(401).json({
      error: 'Missing or invalid Authorization header. Expected Bearer <token>.',
    });
  }

  const idToken = authHeader.slice(7).trim();

  if (!idToken) {
    return res.status(401).json({
      error: 'Authentication token is empty.',
    });
  }

  try {
    const decoded = await getFirebaseAuth().verifyIdToken(idToken);
    req.firebaseUser = decoded;
    return next();
  } catch (error) {
    console.error('Firebase token verification failed:', error.code || error.message);
    return res.status(401).json({
      error: 'Invalid or expired authentication token.',
    });
  }
}

module.exports = { requireAuth };
