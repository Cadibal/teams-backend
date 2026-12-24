const express = require('express');
const User = require('../models/User');
const Organization = require('../models/Organization');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();

router.post('/google', requireAuth, async (req, res, next) => {
  try {
    const { uid, email, name, picture, email_verified: emailVerified, firebase } =
      req.firebaseUser;

    if (!email) {
      return res.status(400).json({
        error: 'Google account did not provide an email address.',
      });
    }

    const provider = firebase?.sign_in_provider || 'google.com';

    let user = await User.findOne({ firebaseUid: uid });

    if (!user) {
      user = await User.findOne({ email: email.toLowerCase() });
    }

    if (user) {
      user.firebaseUid = uid;
      user.email = email.toLowerCase();
      user.name = name || user.name || email.split('@')[0];
      user.photoURL = picture || user.photoURL || '';
      user.provider = provider;
      user.emailVerified = Boolean(emailVerified);
      user.lastLoginAt = new Date();
      await user.save();
    } else {
      user = await User.create({
        firebaseUid: uid,
        email: email.toLowerCase(),
        name: name || email.split('@')[0],
        photoURL: picture || '',
        provider,
        emailVerified: Boolean(emailVerified),
        lastLoginAt: new Date(),
      });
    }

    // Link any organizations where the owner already granted access to this verified Gmail
    if (user.emailVerified) {
      await Organization.updateMany(
        { 'members.email': user.email.toLowerCase() },
        {
          $set: {
            'members.$[elem].user': user._id,
            'members.$[elem].name': user.name,
            'members.$[elem].photoURL': user.photoURL,
          },
        },
        { arrayFilters: [{ 'elem.email': user.email.toLowerCase() }] }
      );
    }

    return res.status(200).json({
      message: 'Signed in successfully.',
      user: user.toSafeJSON(),
    });
  } catch (error) {
    return next(error);
  }
});

router.get('/me', requireAuth, async (req, res, next) => {
  try {
    const user = await User.findOne({ firebaseUid: req.firebaseUser.uid });

    if (!user) {
      return res.status(404).json({
        error: 'User profile not found in database. Please sign in again.',
      });
    }

    return res.status(200).json({
      user: user.toSafeJSON(),
    });
  } catch (error) {
    return next(error);
  }
});

module.exports = router;
