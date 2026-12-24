const fs = require('fs');
const path = require('path');
const { cert, getApps, initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');

function resolveServiceAccountPath() {
  if (process.env.FIREBASE_SERVICE_ACCOUNT_PATH) {
    return path.resolve(process.env.FIREBASE_SERVICE_ACCOUNT_PATH);
  }

  return path.resolve(
    __dirname,
    '..',
    '..',
    'cadibal-firebase-adminsdk-fbsvc-087e4a4d5a.json'
  );
}

function getFirebaseApp() {
  if (getApps().length > 0) {
    return getApps()[0];
  }

  // Prefer inline JSON env var on cloud hosts (e.g. Render) so secrets stay out of Git
  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON.trim();
    const serviceAccount = JSON.parse(raw);
    return initializeApp({
      credential: cert(serviceAccount),
      projectId: serviceAccount.project_id,
    });
  }

  const serviceAccountPath = resolveServiceAccountPath();

  if (!fs.existsSync(serviceAccountPath)) {
    throw new Error(
      `Firebase credentials missing. Set FIREBASE_SERVICE_ACCOUNT_JSON or place service account JSON at: ${serviceAccountPath}`
    );
  }

  const serviceAccount = JSON.parse(fs.readFileSync(serviceAccountPath, 'utf8'));

  return initializeApp({
    credential: cert(serviceAccount),
    projectId: serviceAccount.project_id,
  });
}

function getFirebaseAuth() {
  return getAuth(getFirebaseApp());
}

module.exports = { getFirebaseApp, getFirebaseAuth };
