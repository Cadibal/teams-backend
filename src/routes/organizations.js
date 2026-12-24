const crypto = require('crypto');
const express = require('express');
const mongoose = require('mongoose');
const Organization = require('../models/Organization');
const JoinRequest = require('../models/JoinRequest');
const User = require('../models/User');
const { requireAuth } = require('../middleware/auth');
const { logAudit } = require('../utils/audit');
const { sendPushToEmails } = require('../utils/push');

const router = express.Router();

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function slugify(name) {
  const base = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return base || 'organization';
}

function generateInviteCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let suffix = '';
  for (let i = 0; i < 6; i += 1) {
    suffix += alphabet[crypto.randomInt(0, alphabet.length)];
  }
  return `CAD-${suffix}`;
}

async function generateUniqueSlug(name) {
  const base = slugify(name);
  let candidate = base;
  let counter = 1;

  while (counter <= 50 && (await Organization.exists({ slug: candidate }))) {
    counter += 1;
    candidate = `${base}-${counter}`;
  }
  if (counter > 50) {
    candidate = `${base}-${crypto.randomBytes(3).toString('hex')}`;
  }
  return candidate;
}

async function generateUniqueInviteCode() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const code = generateInviteCode();
    if (!(await Organization.exists({ inviteCode: code }))) {
      return code;
    }
  }
  return `CAD-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

async function findDbUser(req, res) {
  const user = await User.findOne({ firebaseUid: req.firebaseUser.uid });
  if (!user) {
    res.status(404).json({
      error: 'User profile not found in database. Please sign in again.',
    });
    return null;
  }
  return user;
}

async function findUserOrganization(user) {
  return Organization.findOne({
    $or: [
      { owner: user._id },
      { 'members.user': user._id },
      { 'members.email': user.email.toLowerCase() },
    ],
  });
}

async function findOrganizationByEmail(email) {
  const normalized = email.toLowerCase();
  return Organization.findOne({
    $or: [{ ownerEmail: normalized }, { 'members.email': normalized }],
  });
}

function getMemberRole(org, user) {
  const email = user.email.toLowerCase();
  if (org.owner.toString() === user._id.toString() || org.ownerEmail === email) {
    return 'owner';
  }
  const member = org.members.find(
    (m) =>
      (m.user && m.user.toString() === user._id.toString()) || m.email === email
  );
  return member?.role || null;
}

function isOwnerOrAdmin(org, user) {
  const role = getMemberRole(org, user);
  return role === 'owner' || role === 'admin';
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

router.use(requireAuth);

// List all organizations where the current user is owner or member
router.get('/mine', async (req, res, next) => {
  try {
    const user = await findDbUser(req, res);
    if (!user) return undefined;

    const orgs = await Organization.find({
      $or: [
        { owner: user._id },
        { 'members.user': user._id },
        { 'members.email': user.email.toLowerCase() },
      ],
    }).sort({ createdAt: -1 });

    return res.status(200).json({
      organizations: orgs.map((org) => org.toSafeJSON(user.email)),
    });
  } catch (error) {
    return next(error);
  }
});

// Search organizations to join (by name or invite code)
router.get('/search', async (req, res, next) => {
  try {
    const user = await findDbUser(req, res);
    if (!user) return undefined;

    const rawQuery = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const filter = rawQuery
      ? {
          $or: [
            { name: { $regex: escapeRegex(rawQuery), $options: 'i' } },
            { inviteCode: { $regex: escapeRegex(rawQuery), $options: 'i' } },
          ],
        }
      : {};

    const orgs = await Organization.find(filter)
      .sort({ createdAt: -1 })
      .limit(25);

    const orgIds = orgs.map((org) => org._id);
    const myRequests = await JoinRequest.find({
      organization: { $in: orgIds },
      requester: user._id,
    });

    const requestMap = new Map(
      myRequests.map((request) => [request.organization.toString(), request.status])
    );

    const normalizedEmail = user.email.toLowerCase();

    const results = orgs.map((org) => {
      const isOwner = org.ownerEmail === normalizedEmail;
      const isMember = org.members.some(
        (m) =>
          (m.user && m.user.toString() === user._id.toString()) ||
          m.email === normalizedEmail
      );
      const reqStatus = requestMap.get(org._id.toString()) || null;

      let relationship = 'none';
      if (isOwner) relationship = 'owner';
      else if (isMember) relationship = 'member';
      else if (reqStatus === 'pending') relationship = 'pending';
      else if (reqStatus === 'rejected') relationship = 'rejected';

      return {
        id: org._id.toString(),
        name: org.name,
        description: org.description,
        inviteCode: org.inviteCode,
        ownerEmail: org.ownerEmail,
        memberCount: org.members.length,
        relationship,
      };
    });

    return res.status(200).json({ organizations: results });
  } catch (error) {
    return next(error);
  }
});

// Create a new organization
router.post('/', async (req, res, next) => {
  try {
    const user = await findDbUser(req, res);
    if (!user) return undefined;

    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const description =
      typeof req.body?.description === 'string'
        ? req.body.description.trim()
        : '';

    const existingOrg = await findUserOrganization(user);
    if (existingOrg) {
      return res.status(409).json({
        error: `You already belong to "${existingOrg.name}". Each account can only be in one organization.`,
      });
    }

    if (name.length < 2) {
      return res.status(400).json({
        error: 'Organization name must be at least 2 characters.',
      });
    }

    if (name.length > 80) {
      return res.status(400).json({
        error: 'Organization name must be 80 characters or fewer.',
      });
    }

    const [slug, inviteCode] = await Promise.all([
      generateUniqueSlug(name),
      generateUniqueInviteCode(),
    ]);

    const organization = await Organization.create({
      name,
      slug,
      description: description.slice(0, 280),
      inviteCode,
      owner: user._id,
      ownerEmail: user.email.toLowerCase(),
      members: [
        {
          user: user._id,
          email: user.email.toLowerCase(),
          name: user.name || user.email.split('@')[0],
          photoURL: user.photoURL || '',
          role: 'owner',
          position: 'Owner',
          addedAt: new Date(),
        },
      ],
    });

    return res.status(201).json({
      message: 'Organization created successfully.',
      organization: organization.toSafeJSON(user.email),
    });
  } catch (error) {
    return next(error);
  }
});

// Pending join request notifications for organizations owned by the current user
router.get('/notifications', async (req, res, next) => {
  try {
    const user = await findDbUser(req, res);
    if (!user) return undefined;

    const managedOrgs = await Organization.find({
      $or: [
        { owner: user._id },
        {
          members: {
            $elemMatch: {
              email: user.email.toLowerCase(),
              role: { $in: ['owner', 'admin'] },
            },
          },
        },
      ],
    }).select('_id name inviteCode');
    const managedIds = managedOrgs.map((org) => org._id);

    if (managedIds.length === 0) {
      return res.status(200).json({ notifications: [], pendingCount: 0 });
    }

    const requests = await JoinRequest.find({
      organization: { $in: managedIds },
      status: 'pending',
    })
      .populate('organization', 'name inviteCode')
      .sort({ createdAt: -1 });

    const notifications = requests
      .filter((item) => item.organization)
      .map((item) => ({
        id: item._id.toString(),
        organizationId: item.organization._id.toString(),
        organizationName: item.organization.name,
        inviteCode: item.organization.inviteCode,
        requesterName:
          item.requesterName || item.requesterEmail.split('@')[0],
        requesterEmail: item.requesterEmail,
        requesterPhotoURL: item.requesterPhotoURL || '',
        message: item.message || '',
        status: item.status,
        createdAt: item.createdAt,
      }));

    return res.status(200).json({
      notifications,
      pendingCount: notifications.length,
    });
  } catch (error) {
    return next(error);
  }
});

// Send a request to join an organization
router.post('/:id/join-request', async (req, res, next) => {
  try {
    const user = await findDbUser(req, res);
    if (!user) return undefined;

    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid organization ID.' });
    }

    const org = await Organization.findById(id);
    if (!org) {
      return res.status(404).json({ error: 'Organization not found.' });
    }

    const normalizedEmail = user.email.toLowerCase();
    const currentOrg = await findUserOrganization(user);
    if (currentOrg) {
      return res.status(409).json({
        error:
          currentOrg._id.toString() === org._id.toString()
            ? 'You are already a member of this organization.'
            : `You already belong to "${currentOrg.name}". Each account can only be in one organization.`,
      });
    }

    const message =
      typeof req.body?.message === 'string'
        ? req.body.message.trim().slice(0, 240)
        : '';

    const existing = await JoinRequest.findOne({
      organization: org._id,
      requester: user._id,
    });

    if (existing) {
      if (existing.status === 'pending') {
        return res.status(409).json({
          error: 'You already have a pending request for this organization.',
        });
      }

      existing.status = 'pending';
      existing.message = message;
      existing.requesterName = user.name || normalizedEmail.split('@')[0];
      existing.requesterPhotoURL = user.photoURL || '';
      existing.reviewedAt = null;
      existing.reviewedBy = null;
      await existing.save();

      return res.status(200).json({
        message: 'Join request sent again to the organization owner.',
        requestId: existing._id.toString(),
      });
    }

    const joinRequest = await JoinRequest.create({
      organization: org._id,
      requester: user._id,
      requesterEmail: normalizedEmail,
      requesterName: user.name || normalizedEmail.split('@')[0],
      requesterPhotoURL: user.photoURL || '',
      message,
      status: 'pending',
    });

    const approverEmails = org.members
      .filter((m) => m.role === 'owner' || m.role === 'admin')
      .map((m) => m.email);
    sendPushToEmails({
      recipientEmails: approverEmails,
      title: `Join Request • ${org.name}`,
      body: `${user.name || normalizedEmail} requested to join ${org.name}.`,
      data: { type: 'join_request', organizationId: org._id.toString() },
    });

    return res.status(201).json({
      message: 'Join request sent to the organization owner.',
      requestId: joinRequest._id.toString(),
    });
  } catch (error) {
    return next(error);
  }
});

// Owner approves or rejects a join request
router.post('/join-requests/:requestId/respond', async (req, res, next) => {
  try {
    const user = await findDbUser(req, res);
    if (!user) return undefined;

    const { requestId } = req.params;
    const action = req.body?.action;

    if (!mongoose.Types.ObjectId.isValid(requestId)) {
      return res.status(400).json({ error: 'Invalid request ID.' });
    }

    if (action !== 'approve' && action !== 'reject') {
      return res.status(400).json({
        error: 'Action must be "approve" or "reject".',
      });
    }

    const joinRequest = await JoinRequest.findById(requestId);
    if (!joinRequest) {
      return res.status(404).json({ error: 'Join request not found.' });
    }

    const org = await Organization.findById(joinRequest.organization);
    if (!org) {
      return res.status(404).json({ error: 'Organization not found.' });
    }

    if (!isOwnerOrAdmin(org, user)) {
      return res.status(403).json({
        error: 'Only the organization owner or an admin can respond to join requests.',
      });
    }

    if (joinRequest.status !== 'pending') {
      return res.status(409).json({
        error: `This request has already been ${joinRequest.status}.`,
      });
    }

    if (action === 'approve') {
      const normalizedEmail = joinRequest.requesterEmail.toLowerCase();
      const requesterExistingOrg = await findOrganizationByEmail(normalizedEmail);

      if (
        requesterExistingOrg &&
        requesterExistingOrg._id.toString() !== org._id.toString()
      ) {
        joinRequest.status = 'rejected';
        joinRequest.reviewedAt = new Date();
        joinRequest.reviewedBy = user._id;
        await joinRequest.save();
        return res.status(409).json({
          error: `${joinRequest.requesterName || normalizedEmail} already belongs to another organization.`,
        });
      }

      const exists = org.members.some((m) => m.email === normalizedEmail);

      if (!exists) {
        org.members.push({
          user: joinRequest.requester,
          email: normalizedEmail,
          name: joinRequest.requesterName || normalizedEmail.split('@')[0],
          photoURL: joinRequest.requesterPhotoURL || '',
          role: 'member',
          addedAt: new Date(),
        });
        await org.save();
      }

      // Close any other pending join requests from this user
      await JoinRequest.updateMany(
        {
          requesterEmail: normalizedEmail,
          status: 'pending',
          _id: { $ne: joinRequest._id },
        },
        {
          $set: {
            status: 'rejected',
            reviewedAt: new Date(),
            reviewedBy: user._id,
          },
        }
      );
    }

    joinRequest.status = action === 'approve' ? 'approved' : 'rejected';
    joinRequest.reviewedAt = new Date();
    joinRequest.reviewedBy = user._id;
    await joinRequest.save();

    return res.status(200).json({
      message:
        action === 'approve'
          ? `${joinRequest.requesterName || joinRequest.requesterEmail} added to ${org.name}.`
          : `Request from ${joinRequest.requesterEmail} was declined.`,
      organization: org.toSafeJSON(user.email),
    });
  } catch (error) {
    return next(error);
  }
});

// Owner directly adds/grants access to a member by Gmail/email
router.post('/:id/members', async (req, res, next) => {
  try {
    const user = await findDbUser(req, res);
    if (!user) return undefined;

    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid organization ID.' });
    }

    const rawEmail =
      typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';

    if (!isValidEmail(rawEmail)) {
      return res.status(400).json({
        error: 'Please enter a valid Gmail or email address.',
      });
    }

    const org = await Organization.findById(id);
    if (!org) {
      return res.status(404).json({ error: 'Organization not found.' });
    }

    if (!isOwnerOrAdmin(org, user)) {
      return res.status(403).json({
        error: 'Only the organization owner or an admin can add members.',
      });
    }

    const existingMember = org.members.find((m) => m.email === rawEmail);
    if (existingMember) {
      return res.status(409).json({
        error: `${rawEmail} already has access to this organization.`,
      });
    }

    const otherOrg = await findOrganizationByEmail(rawEmail);
    if (otherOrg && otherOrg._id.toString() !== org._id.toString()) {
      return res.status(409).json({
        error: `${rawEmail} already belongs to another organization ("${otherOrg.name}").`,
      });
    }

    const invitedUser = await User.findOne({ email: rawEmail });

    org.members.push({
      user: invitedUser ? invitedUser._id : null,
      email: rawEmail,
      name: invitedUser?.name || rawEmail.split('@')[0],
      photoURL: invitedUser?.photoURL || '',
      role: 'member',
      addedAt: new Date(),
    });
    await org.save();

    // Auto-approve pending request for this org and close requests to other orgs
    await JoinRequest.updateMany(
      { organization: org._id, requesterEmail: rawEmail, status: 'pending' },
      {
        $set: {
          status: 'approved',
          reviewedAt: new Date(),
          reviewedBy: user._id,
        },
      }
    );
    await JoinRequest.updateMany(
      {
        organization: { $ne: org._id },
        requesterEmail: rawEmail,
        status: 'pending',
      },
      {
        $set: {
          status: 'rejected',
          reviewedAt: new Date(),
          reviewedBy: user._id,
        },
      }
    );

    return res.status(201).json({
      message: invitedUser
        ? `${rawEmail} added to ${org.name}.`
        : `${rawEmail} granted access. They will join automatically once they sign in with Google.`,
      organization: org.toSafeJSON(user.email),
    });
  } catch (error) {
    return next(error);
  }
});

// Owner or Admin updates a member's role/position
router.patch('/:id/members/:email', async (req, res, next) => {
  try {
    const user = await findDbUser(req, res);
    if (!user) return undefined;

    const { id } = req.params;
    const targetEmail = decodeURIComponent(req.params.email || '')
      .trim()
      .toLowerCase();

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid organization ID.' });
    }

    const org = await Organization.findById(id);
    if (!org) {
      return res.status(404).json({ error: 'Organization not found.' });
    }

    const actorRole = getMemberRole(org, user);
    if (actorRole !== 'owner' && actorRole !== 'admin') {
      return res.status(403).json({
        error: 'Only the organization owner or an admin can update member positions.',
      });
    }

    const target = org.members.find((m) => m.email === targetEmail);
    if (!target) {
      return res.status(404).json({ error: 'Member not found in this organization.' });
    }

    const hasRoleUpdate = Object.prototype.hasOwnProperty.call(req.body || {}, 'role');
    const hasPositionUpdate = Object.prototype.hasOwnProperty.call(
      req.body || {},
      'position'
    );

    if (!hasRoleUpdate && !hasPositionUpdate) {
      return res.status(400).json({
        error: 'Provide a role or position to update.',
      });
    }

    if (hasRoleUpdate) {
      const nextRole = req.body.role;
      if (actorRole !== 'owner') {
        return res.status(403).json({
          error: 'Only the organization owner can promote or demote admins.',
        });
      }
      if (target.role === 'owner' || target.email === org.ownerEmail) {
        return res.status(400).json({
          error: 'The organization owner role cannot be changed.',
        });
      }
      if (nextRole !== 'admin' && nextRole !== 'member') {
        return res.status(400).json({
          error: 'Role must be "admin" or "member".',
        });
      }
      target.role = nextRole;
    }

    if (hasPositionUpdate) {
      if (
        actorRole === 'admin' &&
        (target.role === 'owner' || target.role === 'admin') &&
        target.email !== user.email.toLowerCase()
      ) {
        return res.status(403).json({
          error: 'Admins cannot change the owner or another admin position.',
        });
      }
      const nextPosition =
        typeof req.body.position === 'string'
          ? req.body.position.trim().slice(0, 60)
          : '';
      target.position = nextPosition;
    }

    await org.save();

    logAudit({
      organizationId: org._id,
      actorEmail: user.email,
      actorName: user.name,
      action: 'UPDATE_MEMBER',
      module: 'organization',
      target: target.email,
      details: `role=${target.role}, position=${target.position || ''}`,
    });

    return res.status(200).json({
      message: `Updated ${target.name || target.email}.`,
      organization: org.toSafeJSON(user.email),
    });
  } catch (error) {
    return next(error);
  }
});

// Transfer full organization ownership (Super Admin) to another active member
router.post('/:id/transfer-ownership', async (req, res, next) => {
  try {
    const user = await findDbUser(req, res);
    if (!user) return undefined;

    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid organization ID.' });
    }

    const org = await Organization.findById(id);
    if (!org) {
      return res.status(404).json({ error: 'Organization not found.' });
    }

    if (org.owner.toString() !== user._id.toString()) {
      return res.status(403).json({
        error: 'Only the current Owner (Super Admin) can transfer ownership.',
      });
    }

    const targetEmail =
      typeof req.body?.targetEmail === 'string'
        ? req.body.targetEmail.trim().toLowerCase()
        : '';
    const previousOwnerRole =
      req.body?.previousOwnerRole === 'member' ? 'member' : 'admin';

    if (!targetEmail || targetEmail === org.ownerEmail) {
      return res.status(400).json({
        error: 'Select another member to transfer ownership to.',
      });
    }

    const targetMember = org.members.find((m) => m.email === targetEmail);
    if (!targetMember) {
      return res.status(404).json({
        error: 'Selected member does not belong to this organization.',
      });
    }

    if (!targetMember.user) {
      return res.status(400).json({
        error:
          'That member must sign in with Google at least once before receiving ownership.',
      });
    }

    const oldOwnerEmail = org.ownerEmail;
    const oldOwnerMember = org.members.find((m) => m.email === oldOwnerEmail);

    org.owner = targetMember.user;
    org.ownerEmail = targetMember.email;

    targetMember.role = 'owner';
    targetMember.hrmRole = 'super_admin';
    if (!targetMember.position || targetMember.position === 'Member') {
      targetMember.position = 'Owner';
    }

    if (oldOwnerMember) {
      oldOwnerMember.role = previousOwnerRole === 'member' ? 'member' : 'admin';
      oldOwnerMember.hrmRole =
        previousOwnerRole === 'member' ? 'employee' : 'admin';
      if (oldOwnerMember.position === 'Owner') {
        oldOwnerMember.position =
          previousOwnerRole === 'member' ? 'Member' : 'Admin';
      }
    }

    await org.save();

    logAudit({
      organizationId: org._id,
      actorEmail: user.email,
      actorName: user.name,
      action: 'TRANSFER_OWNERSHIP',
      module: 'organization',
      target: targetMember.email,
      details: `Previous owner role set to ${previousOwnerRole}`,
    });

    return res.status(200).json({
      message: `Full ownership transferred to ${targetMember.name || targetMember.email}.`,
      organization: org.toSafeJSON(user.email),
    });
  } catch (error) {
    return next(error);
  }
});

// Owner removes a non-owner member (admin can remove regular members)
router.delete('/:id/members/:email', async (req, res, next) => {
  try {
    const user = await findDbUser(req, res);
    if (!user) return undefined;

    const { id } = req.params;
    const targetEmail = decodeURIComponent(req.params.email || '')
      .trim()
      .toLowerCase();

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid organization ID.' });
    }

    const org = await Organization.findById(id);
    if (!org) {
      return res.status(404).json({ error: 'Organization not found.' });
    }

    const actorRole = getMemberRole(org, user);
    if (actorRole !== 'owner' && actorRole !== 'admin') {
      return res.status(403).json({
        error: 'Only the organization owner or an admin can remove members.',
      });
    }

    if (targetEmail === org.ownerEmail) {
      return res.status(400).json({
        error: 'The organization owner cannot be removed.',
      });
    }

    const target = org.members.find((m) => m.email === targetEmail);
    if (!target) {
      return res.status(404).json({
        error: 'Member not found in this organization.',
      });
    }

    if (actorRole === 'admin' && target.role === 'admin') {
      return res.status(403).json({
        error: 'Only the organization owner can remove another admin.',
      });
    }

    org.members = org.members.filter((m) => m.email !== targetEmail);

    await org.save();

    logAudit({
      organizationId: org._id,
      actorEmail: user.email,
      actorName: user.name,
      action: 'TRANSFER_OWNERSHIP',
      module: 'organization',
      target: targetMember.email,
      details: `Previous owner role set to ${previousOwnerRole}`,
    });

    return res.status(200).json({
      message: `${targetEmail} removed from ${org.name}.`,
      organization: org.toSafeJSON(user.email),
    });
  } catch (error) {
    return next(error);
  }
});

module.exports = router;
