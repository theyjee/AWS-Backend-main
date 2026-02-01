const admin = require('firebase-admin');
const path = require('path');

// Initialize Firebase Admin SDK using environment variables OR JSON file fallback
let firebaseConfig;

if (process.env.FIREBASE_PRIVATE_KEY && process.env.FIREBASE_CLIENT_EMAIL && process.env.FIREBASE_PROJECT_ID) {
  // Use environment variables (recommended for production)
  console.log('Using Firebase environment variables');
  firebaseConfig = {
    type: 'service_account',
    project_id: process.env.FIREBASE_PROJECT_ID,
    private_key_id: process.env.FIREBASE_PRIVATE_KEY_ID,
    private_key: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n'), // Handle newlines in private key
    client_email: process.env.FIREBASE_CLIENT_EMAIL,
    client_id: process.env.FIREBASE_CLIENT_ID,
    auth_uri: 'https://accounts.google.com/o/oauth2/auth',
    token_uri: 'https://oauth2.googleapis.com/token',
    auth_provider_x509_cert_url: 'https://www.googleapis.com/oauth2/v1/certs',
    client_x509_cert_url: `https://www.googleapis.com/robot/v1/metadata/x509/${encodeURIComponent(process.env.FIREBASE_CLIENT_EMAIL)}`
  };
} else {
  // Fallback to JSON file (for local development)
  console.log('Using Firebase service account JSON file');
  try {
    firebaseConfig = require('./firebase-service-account.json');
  } catch (error) {
    console.error('Failed to load Firebase credentials. Please set environment variables or provide service account JSON.');
    throw new Error('Firebase configuration not found');
  }
}

admin.initializeApp({
  credential: admin.credential.cert(firebaseConfig),
  projectId: firebaseConfig.project_id || process.env.FIREBASE_PROJECT_ID
});

const auth = admin.auth();
const db = admin.firestore();

// Firebase Auth middleware to verify tokens
const verifyFirebaseToken = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'No token provided' });
    }

    const token = authHeader.split('Bearer ')[1];

    try {
      const decodedToken = await auth.verifyIdToken(token);
      req.user = {
        uid: decodedToken.uid,
        email: decodedToken.email,
        emailVerified: decodedToken.email_verified,
        // Map Firebase UID to our system's user ID
        firebaseUid: decodedToken.uid
      };
      next();
    } catch (error) {
      console.error('Token verification error:', error);
      return res.status(401).json({ error: 'Invalid token' });
    }
  } catch (error) {
    console.error('Auth middleware error:', error);
    return res.status(500).json({ error: 'Authentication error' });
  }
};

// Optional middleware - allows requests with or without authentication
const optionalAuth = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      // No token provided, continue without user
      req.user = null;
      return next();
    }

    const token = authHeader.split('Bearer ')[1];

    try {
      const decodedToken = await auth.verifyIdToken(token);
      req.user = {
        uid: decodedToken.uid,
        email: decodedToken.email,
        emailVerified: decodedToken.email_verified,
        firebaseUid: decodedToken.uid
      };
    } catch (error) {
      // Invalid token, continue without user
      req.user = null;
    }

    next();
  } catch (error) {
    console.error('Optional auth middleware error:', error);
    req.user = null;
    next();
  }
};

// Create or update user in database when they sign up/sign in
const syncUserWithDatabase = async (firebaseUser) => {
  try {
    const User = require('../models/User');

    let user = await User.findOne({ firebaseUid: firebaseUser.uid });

    if (!user) {
      // Create new user
      user = new User({
        firebaseUid: firebaseUser.uid,
        email: firebaseUser.email,
        name: firebaseUser.displayName || firebaseUser.email.split('@')[0],
        profileImage: firebaseUser.photoURL || null,
        createdAt: new Date(),
        // Initialize quiz statistics
        totalQuizzes: 0,
        totalCorrect: 0,
        totalPointsEarned: 0,
        averageScore: 0
      });
      await user.save();
    } else {
      // Update existing user
      user.email = firebaseUser.email;
      user.name = firebaseUser.displayName || user.name;
      user.profileImage = firebaseUser.photoURL || user.profileImage;
      user.lastLogin = new Date();
      await user.save();
    }

    return user;
  } catch (error) {
    console.error('Error syncing user with database:', error);
    throw error;
  }
};

// Get user custom claims (for admin role)
const getUserClaims = async (uid) => {
  try {
    const user = await auth.getUser(uid);
    return user.customClaims || {};
  } catch (error) {
    console.error('Error getting user claims:', error);
    return {};
  }
};

// Set user as admin
const setAdminRole = async (uid) => {
  try {
    await auth.setCustomUserClaims(uid, { admin: true });
    return true;
  } catch (error) {
    console.error('Error setting admin role:', error);
    return false;
  }
};

// Remove admin role
const removeAdminRole = async (uid) => {
  try {
    const user = await auth.getUser(uid);
    const claims = user.customClaims || {};
    delete claims.admin;
    await auth.setCustomUserClaims(uid, claims);
    return true;
  } catch (error) {
    console.error('Error removing admin role:', error);
    return false;
  }
};

module.exports = {
  admin,
  auth,
  db,
  verifyFirebaseToken,
  optionalAuth,
  syncUserWithDatabase,
  getUserClaims,
  setAdminRole,
  removeAdminRole
};