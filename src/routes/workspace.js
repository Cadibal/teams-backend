const express = require('express');
const mongoose = require('mongoose');
const User = require('../models/User');
const Organization = require('../models/Organization');
const Role = require('../models/Role');
const Department = require('../models/Department');
const Position = require('../models/Position');
const Message = require('../models/Message');
const Task = require('../models/Task');
const Performance = require('../models/Performance');
const DailyReport = require('../models/DailyReport');
const Attendance = require('../models/Attendance');
const PermissionMatrix = require('../models/PermissionMatrix');
const AuditLog = require('../models/AuditLog');
const ProjectItem = require('../models/ProjectItem');
const HiringItem = require('../models/HiringItem');
const { requireAuth } = require('../middleware/auth');
const { getFirebaseApp } = require('../config/firebase');
const { getMessaging } = require('firebase-admin/messaging');
const { emitToOrg } = require('../config/socket');
const { sendPushToEmails } = require('../utils/push');
const { logAudit } = require('../utils/audit');

const router = express.Router();

function todayISO() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function addDaysISO(baseISO, delta) {
  const [y, m, d] = baseISO.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() + delta);
  const yy = dt.getFullYear();
  const mm = String(dt.getMonth() + 1).padStart(2, '0');
  const dd = String(dt.getDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function isValidDateISO(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function serializeRole(role) {
  return {
    id: role._id.toString(),
    name: role.name,
    parentRoleId: role.parentRole ? role.parentRole.toString() : null,
    canAssignTasks: Boolean(role.canAssignTasks),
    sidebarPermissions: Array.isArray(role.sidebarPermissions)
      ? role.sidebarPermissions
      : [],
    color: role.color || 'slate',
  };
}

function getMemberRecord(org, user) {
  const email = user.email.toLowerCase();
  return org.members.find(
    (m) =>
      (m.user && m.user.toString() === user._id.toString()) || m.email === email
  );
}

function getBaseRole(org, user) {
  const email = user.email.toLowerCase();
  if (org.owner.toString() === user._id.toString() || org.ownerEmail === email) {
    return 'owner';
  }
  const member = getMemberRecord(org, user);
  return member?.role || 'member';
}

function getDescendantRoleIds(roles, rootRoleId) {
  const result = new Set();
  if (!rootRoleId) return result;
  const queue = [rootRoleId.toString()];

  while (queue.length > 0) {
    const current = queue.shift();
    for (const r of roles) {
      if (r.parentRole && r.parentRole.toString() === current) {
        const rid = r._id.toString();
        if (!result.has(rid)) {
          result.add(rid);
          queue.push(rid);
        }
      }
    }
  }
  return result;
}

function getRoleLabel(member, roleMap) {
  if (member?.customRole) {
    const custom = roleMap.get(member.customRole.toString());
    if (custom) return custom.name;
  }
  if (member?.position) return member.position;
  if (member?.role === 'owner') return 'Owner';
  if (member?.role === 'admin') return 'Admin';
  return 'Member';
}

function buildEffectiveContext(org, roles, user, positions = [], matrixPerms = null) {
  const email = user.email.toLowerCase();
  const baseRole = getBaseRole(org, user);
  const member = getMemberRecord(org, user);
  const roleMap = new Map(roles.map((r) => [r._id.toString(), r]));
  const posMap = new Map(positions.map((p) => [p._id.toString(), p]));
  const myPosition = member?.positionId
    ? posMap.get(member.positionId.toString()) || null
    : null;
  const isOwnerOrAdmin = baseRole === 'owner' || baseRole === 'admin';
  const myCustomRole = member?.customRole
    ? roleMap.get(member.customRole.toString()) || null
    : null;

  const canAssignTasks =
    isOwnerOrAdmin ||
    Boolean(myPosition?.canAssignTasks) ||
    Boolean(myCustomRole?.canAssignTasks) ||
    member?.hrmRole === 'dept_manager';

  let sidebarPermissions;
  if (isOwnerOrAdmin) {
    sidebarPermissions = [...Role.ALL_SIDEBAR_KEYS];
  } else if (myCustomRole) {
    const set = new Set(myCustomRole.sidebarPermissions || []);
    set.add('dashboard');
    set.add('company_tree'); // Always visible to everyone inside a company
    set.add('settings');
    sidebarPermissions = Role.ALL_SIDEBAR_KEYS.filter((k) => set.has(k));
  } else {
    sidebarPermissions = [
      'dashboard',
      'company_tree',
      'hrm',
      'erp',
      'recruitment',
      'leaves',
      'chat',
      'schedule',
      'meetings',
      'tasks',
      'projects',
      'reports',
      'attendance',
      'team',
      'settings',
    ];
  }

  // Enforce Permission Matrix visibility on non-owner/admin members
  if (!isOwnerOrAdmin && matrixPerms) {
    const blocked = new Set();
    if (matrixPerms.rolesAndAccess === 'No') blocked.add('roles');
    if (matrixPerms.projectsAndFiles === 'No') blocked.add('projects');
    if (matrixPerms.communityChat === 'No') blocked.add('chat');
    if (matrixPerms.schedule === 'No') blocked.add('schedule');
    if (matrixPerms.erpAccess === 'No') blocked.add('erp');
    if (matrixPerms.meetings === 'No') blocked.add('meetings');
    if (
      matrixPerms.recruitment === 'No' &&
      matrixPerms.hiringRequest === 'No'
    ) {
      blocked.add('recruitment');
    }
    sidebarPermissions = sidebarPermissions.filter((k) => !blocked.has(k));
  }

  // Subordinates this user can assign tasks to / rate / review reports from
  let assignableMembers = [];
  if (isOwnerOrAdmin) {
    assignableMembers = org.members.filter((m) => m.email !== email);
  } else if (canAssignTasks) {
    const descendants = getDescendantRoleIds(roles, myCustomRole?._id);
    const myDeptId = member?.departmentId ? member.departmentId.toString() : null;
    const myLevel = myPosition?.level || (member?.hrmRole === 'dept_manager' ? 80 : 0);
    assignableMembers = org.members.filter((m) => {
      if (m.email === email || m.role === 'owner') return false;
      if (m.reportsTo && m.reportsTo.toLowerCase() === email) return true;
      if (m.customRole && descendants.has(m.customRole.toString())) return true;
      // Same department & strictly lower position level (Head -> Manager/Employee/Intern)
      const mDeptId = m.departmentId ? m.departmentId.toString() : null;
      if (myDeptId && mDeptId === myDeptId) {
        const mPos = m.positionId ? posMap.get(m.positionId.toString()) : null;
        const mLevel = mPos?.level || 40;
        if (mLevel < myLevel) return true;
      }
      return false;
    });
  }

  // Managers/heads above this user (for upward requests & daily reports)
  let upperManagers = [];
  if (baseRole !== 'owner') {
    const upperMap = new Map();

    // Direct reportsTo
    if (member?.reportsTo) {
      const mgr = org.members.find(
        (m) => m.email === member.reportsTo.toLowerCase()
      );
      if (mgr && mgr.email !== email) upperMap.set(mgr.email, mgr);
    }

    // Parent custom role holders
    if (myCustomRole?.parentRole) {
      const parentId = myCustomRole.parentRole.toString();
      for (const m of org.members) {
        if (m.email !== email && m.customRole?.toString() === parentId) {
          upperMap.set(m.email, m);
        }
      }
    }

    // Include Owner/Admins if no direct head or as escalation
    if (upperMap.size === 0 || baseRole === 'member') {
      for (const m of org.members) {
        if (
          m.email !== email &&
          (m.role === 'owner' || m.role === 'admin') &&
          upperMap.size === 0
        ) {
          upperMap.set(m.email, m);
        }
      }
    }

    upperManagers = Array.from(upperMap.values());
  }

  // Daily report target: head if user has a non-owner/admin head above them; otherwise admin/owner
  const headTarget = upperManagers.find(
    (m) => m.role !== 'owner' && m.role !== 'admin'
  );
  const reportRecipient = headTarget
    ? {
        type: 'head',
        email: headTarget.email,
        name: headTarget.name || headTarget.email.split('@')[0],
        roleLabel: getRoleLabel(headTarget, roleMap),
      }
    : {
        type: 'admin',
        email: org.ownerEmail,
        name:
          org.members.find((m) => m.email === org.ownerEmail)?.name ||
          'Admin / Owner',
        roleLabel: 'Owner / Admin',
      };

  const serializeMemberRef = (m) => ({
    email: m.email,
    name: m.name || m.email.split('@')[0],
    photoURL: m.photoURL || '',
    role: m.role,
    position: m.position || '',
    roleLabel: getRoleLabel(m, roleMap),
  });

  return {
    baseRole,
    isOwnerOrAdmin,
    canAssignTasks,
    myRoleLabel: getRoleLabel(member, roleMap),
    myCustomRole: myCustomRole ? serializeRole(myCustomRole) : null,
    sidebarPermissions,
    assignableMembers: assignableMembers.map(serializeMemberRef),
    upperManagers: upperManagers.map(serializeMemberRef),
    reportRecipient,
  };
}

async function resolveWorkspace(req, res) {
  const user = await User.findOne({ firebaseUid: req.firebaseUser.uid });
  if (!user) {
    res.status(404).json({ error: 'User profile not found. Please sign in again.' });
    return null;
  }

  const org = await Organization.findOne({
    $or: [
      { owner: user._id },
      { 'members.user': user._id },
      { 'members.email': user.email.toLowerCase() },
    ],
  });

  if (!org) {
    res.status(404).json({ error: 'Join or create an organization first.' });
    return null;
  }

  const roles = await Role.find({ organization: org._id }).sort({ createdAt: 1 });
  const [departments, positions, matrixDoc] = await Promise.all([
    Department.find({ organization: org._id }),
    Position.find({ organization: org._id }),
    PermissionMatrix.findOne({ organization: org._id }),
  ]);
  const deptMap = new Map(departments.map((d) => [d._id.toString(), d]));
  const posMap = new Map(positions.map((p) => [p._id.toString(), p]));
  const member = getMemberRecord(org, user);
  const myHrmRole =
    member?.role === 'owner'
      ? 'super_admin'
      : member?.hrmRole || (member?.role === 'admin' ? 'admin' : 'employee');
  const matrix = matrixDoc?.matrix || PermissionMatrix.DEFAULT_MATRIX;
  const matrixPerms =
    matrix[myHrmRole] || PermissionMatrix.DEFAULT_MATRIX[myHrmRole] || null;
  const context = buildEffectiveContext(org, roles, user, positions, matrixPerms);
  const roleMap = new Map(roles.map((r) => [r._id.toString(), r]));

  return { user, org, roles, roleMap, departments, deptMap, positions, posMap, context };
}

router.use(requireAuth);

// --- WORKSPACE CONTEXT ---
router.get('/context', async (req, res, next) => {
  try {
    const ws = await resolveWorkspace(req, res);
    if (!ws) return undefined;

    const { org, roles, context } = ws;

    const pendingRequestsCount = await Task.countDocuments({
      organization: org._id,
      type: 'request',
      status: 'pending_request',
      ...(context.isOwnerOrAdmin
        ? {}
        : { requestedToEmail: ws.user.email.toLowerCase() }),
    });

    return res.status(200).json({
      allSidebarKeys: Role.ALL_SIDEBAR_KEYS,
      roles: roles.map(serializeRole),
      permissions: context,
      pendingTaskRequestsCount: pendingRequestsCount,
    });
  } catch (error) {
    return next(error);
  }
});

// --- CUSTOM ROLES & HIERARCHY ---
router.get('/roles', async (req, res, next) => {
  try {
    const ws = await resolveWorkspace(req, res);
    if (!ws) return undefined;

    return res.status(200).json({
      roles: ws.roles.map(serializeRole),
      allSidebarKeys: Role.ALL_SIDEBAR_KEYS,
    });
  } catch (error) {
    return next(error);
  }
});

router.post('/roles', async (req, res, next) => {
  try {
    const ws = await resolveWorkspace(req, res);
    if (!ws) return undefined;

    if (!ws.context.isOwnerOrAdmin) {
      return res.status(403).json({
        error: 'Only the organization owner or admin can create roles.',
      });
    }

    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (name.length < 2 || name.length > 50) {
      return res.status(400).json({
        error: 'Role name must be between 2 and 50 characters.',
      });
    }

    let parentRole = null;
    if (req.body?.parentRoleId) {
      if (!mongoose.Types.ObjectId.isValid(req.body.parentRoleId)) {
        return res.status(400).json({ error: 'Invalid parent role ID.' });
      }
      const parent = await Role.findOne({
        _id: req.body.parentRoleId,
        organization: ws.org._id,
      });
      if (!parent) {
        return res.status(404).json({ error: 'Parent role not found.' });
      }
      parentRole = parent._id;
    }

    const allowedKeys = new Set(Role.ALL_SIDEBAR_KEYS);
    const requestedPerms = Array.isArray(req.body?.sidebarPermissions)
      ? req.body.sidebarPermissions.filter((k) => allowedKeys.has(k))
      : ['dashboard', 'chat', 'schedule', 'tasks', 'reports', 'attendance', 'settings'];
    if (!requestedPerms.includes('dashboard')) requestedPerms.unshift('dashboard');
    if (!requestedPerms.includes('company_tree')) requestedPerms.splice(1, 0, 'company_tree');
    if (!requestedPerms.includes('settings')) requestedPerms.push('settings');

    const allowedColors = ['orange', 'indigo', 'emerald', 'sky', 'rose', 'amber', 'slate'];
    const color = allowedColors.includes(req.body?.color) ? req.body.color : 'indigo';

    const existing = await Role.findOne({
      organization: ws.org._id,
      name: { $regex: `^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' },
    });
    if (existing) {
      return res.status(409).json({ error: `Role "${name}" already exists.` });
    }

    const role = await Role.create({
      organization: ws.org._id,
      name,
      parentRole,
      canAssignTasks: Boolean(req.body?.canAssignTasks),
      sidebarPermissions: Array.from(new Set(requestedPerms)),
      color,
      createdBy: ws.user._id,
    });

    return res.status(201).json({
      message: `Role "${role.name}" created.`,
      role: serializeRole(role),
    });
  } catch (error) {
    return next(error);
  }
});

router.patch('/roles/:roleId', async (req, res, next) => {
  try {
    const ws = await resolveWorkspace(req, res);
    if (!ws) return undefined;

    if (!ws.context.isOwnerOrAdmin) {
      return res.status(403).json({
        error: 'Only the organization owner or admin can update roles.',
      });
    }

    const { roleId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(roleId)) {
      return res.status(400).json({ error: 'Invalid role ID.' });
    }

    const role = await Role.findOne({ _id: roleId, organization: ws.org._id });
    if (!role) return res.status(404).json({ error: 'Role not found.' });

    if (typeof req.body?.name === 'string' && req.body.name.trim().length >= 2) {
      role.name = req.body.name.trim().slice(0, 50);
    }

    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'parentRoleId')) {
      const nextParent = req.body.parentRoleId;
      if (!nextParent) {
        role.parentRole = null;
      } else if (nextParent === role._id.toString()) {
        return res.status(400).json({ error: 'A role cannot report to itself.' });
      } else if (mongoose.Types.ObjectId.isValid(nextParent)) {
        const descendants = getDescendantRoleIds(ws.roles, role._id);
        if (descendants.has(nextParent)) {
          return res.status(400).json({ error: 'Circular role hierarchy is not allowed.' });
        }
        role.parentRole = nextParent;
      }
    }

    if (typeof req.body?.canAssignTasks === 'boolean') {
      role.canAssignTasks = req.body.canAssignTasks;
    }

    if (Array.isArray(req.body?.sidebarPermissions)) {
      const allowedKeys = new Set(Role.ALL_SIDEBAR_KEYS);
      const perms = req.body.sidebarPermissions.filter((k) => allowedKeys.has(k));
      if (!perms.includes('dashboard')) perms.unshift('dashboard');
      if (!perms.includes('company_tree')) perms.splice(1, 0, 'company_tree');
      if (!perms.includes('settings')) perms.push('settings');
      role.sidebarPermissions = Array.from(new Set(perms));
    }

    const allowedColors = ['orange', 'indigo', 'emerald', 'sky', 'rose', 'amber', 'slate'];
    if (allowedColors.includes(req.body?.color)) {
      role.color = req.body.color;
    }

    await role.save();
    return res.status(200).json({
      message: `Role "${role.name}" updated.`,
      role: serializeRole(role),
    });
  } catch (error) {
    return next(error);
  }
});

router.delete('/roles/:roleId', async (req, res, next) => {
  try {
    const ws = await resolveWorkspace(req, res);
    if (!ws) return undefined;

    if (!ws.context.isOwnerOrAdmin) {
      return res.status(403).json({
        error: 'Only the organization owner or admin can delete roles.',
      });
    }

    const { roleId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(roleId)) {
      return res.status(400).json({ error: 'Invalid role ID.' });
    }

    const role = await Role.findOneAndDelete({
      _id: roleId,
      organization: ws.org._id,
    });
    if (!role) return res.status(404).json({ error: 'Role not found.' });

    // Detach children roles & member assignments
    await Role.updateMany(
      { organization: ws.org._id, parentRole: role._id },
      { $set: { parentRole: null } }
    );
    for (const m of ws.org.members) {
      if (m.customRole && m.customRole.toString() === role._id.toString()) {
        m.customRole = null;
      }
    }
    await ws.org.save();

    return res.status(200).json({
      message: `Role "${role.name}" deleted.`,
      organization: ws.org.toSafeJSON(ws.user.email),
    });
  } catch (error) {
    return next(error);
  }
});

// Assign custom role and/or reportsTo head email for a member
router.patch('/members/:email/assignment', async (req, res, next) => {
  try {
    const ws = await resolveWorkspace(req, res);
    if (!ws) return undefined;

    if (!ws.context.isOwnerOrAdmin) {
      return res.status(403).json({
        error: 'Only the organization owner or admin can assign roles.',
      });
    }

    const targetEmail = decodeURIComponent(req.params.email || '').trim().toLowerCase();
    const member = ws.org.members.find((m) => m.email === targetEmail);
    if (!member) {
      return res.status(404).json({ error: 'Member not found.' });
    }

    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'customRoleId')) {
      const roleId = req.body.customRoleId;
      if (!roleId) {
        member.customRole = null;
      } else if (mongoose.Types.ObjectId.isValid(roleId)) {
        const foundRole = ws.roles.find((r) => r._id.toString() === roleId);
        if (!foundRole) return res.status(404).json({ error: 'Custom role not found.' });
        member.customRole = foundRole._id;
        member.position = foundRole.name;
      }
    }

    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'reportsTo')) {
      const mgrEmail =
        typeof req.body.reportsTo === 'string'
          ? req.body.reportsTo.trim().toLowerCase()
          : '';
      if (mgrEmail && mgrEmail === targetEmail) {
        return res.status(400).json({ error: 'A member cannot report to themselves.' });
      }
      member.reportsTo = mgrEmail;
    }

    await ws.org.save();

    return res.status(200).json({
      message: `Updated hierarchy for ${member.name || member.email}.`,
      organization: ws.org.toSafeJSON(ws.user.email),
    });
  } catch (error) {
    return next(error);
  }
});

// --- COMMUNITY CHAT ---
async function sendChatPushNotifications({ org, senderEmail, senderName, text }) {
  try {
    const recipientEmails = org.members
      .map((m) => m.email.toLowerCase())
      .filter((email) => email !== senderEmail.toLowerCase());

    if (recipientEmails.length === 0) return;

    const recipients = await User.find({
      email: { $in: recipientEmails },
      fcmTokens: { $exists: true, $ne: [] },
    }).select('_id fcmTokens');

    const tokens = [];
    const tokenOwnerMap = new Map();
    for (const r of recipients) {
      for (const token of r.fcmTokens || []) {
        if (token) {
          tokens.push(token);
          tokenOwnerMap.set(token, r._id);
        }
      }
    }

    if (tokens.length === 0) return;

    const preview = text.length > 100 ? `${text.slice(0, 97)}...` : text;
    const messaging = getMessaging(getFirebaseApp());

    // FCM sendEachForMulticast supports up to 500 tokens per batch
    for (let i = 0; i < tokens.length; i += 500) {
      const batch = tokens.slice(i, i + 500);
      const response = await messaging.sendEachForMulticast({
        tokens: batch,
        notification: {
          title: `${senderName} • ${org.name}`,
          body: preview,
        },
        data: {
          type: 'community_chat',
          organizationId: org._id.toString(),
          organizationName: org.name,
          senderEmail,
          senderName,
          url: '/dashboard',
        },
        webpush: {
          notification: {
            icon: '/IMG_0007.PNG',
            badge: '/IMG_0007.PNG',
          },
          fcmOptions: {
            link: '/dashboard',
          },
        },
      });

      const invalidTokens = [];
      response.responses.forEach((res, idx) => {
        const code = res.error?.code || '';
        if (
          !res.success &&
          (code === 'messaging/registration-token-not-registered' ||
            code === 'messaging/invalid-registration-token')
        ) {
          invalidTokens.push(batch[idx]);
        }
      });

      if (invalidTokens.length > 0) {
        await User.updateMany(
          { fcmTokens: { $in: invalidTokens } },
          { $pull: { fcmTokens: { $in: invalidTokens } } }
        );
      }
    }
  } catch (error) {
    console.error('FCM chat push failed:', error.code || error.message);
  }
}

router.post('/notifications/token', async (req, res, next) => {
  try {
    const user = await User.findOne({ firebaseUid: req.firebaseUser.uid });
    if (!user) {
      return res.status(404).json({ error: 'User not found.' });
    }

    const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    if (!token) {
      return res.status(400).json({ error: 'FCM token is required.' });
    }

    await User.updateOne(
      { _id: user._id },
      { $addToSet: { fcmTokens: token } }
    );

    return res.status(200).json({ message: 'Push notification token saved.' });
  } catch (error) {
    return next(error);
  }
});

router.delete('/notifications/token', async (req, res, next) => {
  try {
    const user = await User.findOne({ firebaseUid: req.firebaseUser.uid });
    if (!user) {
      return res.status(404).json({ error: 'User not found.' });
    }

    const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    if (token) {
      await User.updateOne(
        { _id: user._id },
        { $pull: { fcmTokens: token } }
      );
    }

    return res.status(200).json({ message: 'Push notification token removed.' });
  } catch (error) {
    return next(error);
  }
});

router.get('/chat', async (req, res, next) => {
  try {
    const ws = await resolveWorkspace(req, res);
    if (!ws) return undefined;

    const messages = await Message.find({ organization: ws.org._id })
      .sort({ createdAt: -1 })
      .limit(100);

    return res.status(200).json({
      messages: messages.reverse().map((m) => ({
        id: m._id.toString(),
        senderEmail: m.senderEmail,
        senderName: m.senderName,
        senderPhotoURL: m.senderPhotoURL,
        senderRoleLabel: m.senderRoleLabel,
        text: m.text,
        createdAt: m.createdAt,
      })),
    });
  } catch (error) {
    return next(error);
  }
});

router.post('/chat', async (req, res, next) => {
  try {
    const ws = await resolveWorkspace(req, res);
    if (!ws) return undefined;

    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text) {
      return res.status(400).json({ error: 'Message cannot be empty.' });
    }

    const msg = await Message.create({
      organization: ws.org._id,
      sender: ws.user._id,
      senderEmail: ws.user.email.toLowerCase(),
      senderName: ws.user.name || ws.user.email.split('@')[0],
      senderPhotoURL: ws.user.photoURL || '',
      senderRoleLabel: ws.context.myRoleLabel,
      text: text.slice(0, 1500),
    });

    // Real-time Socket.IO emit to everyone in the organization
    const serializedMsg = {
      id: msg._id.toString(),
      senderEmail: msg.senderEmail,
      senderName: msg.senderName,
      senderPhotoURL: msg.senderPhotoURL,
      senderRoleLabel: msg.senderRoleLabel,
      text: msg.text,
      createdAt: msg.createdAt,
    };
    emitToOrg(ws.org._id, 'chat:message', serializedMsg);

    // Fire-and-forget FCM push notifications to all other members in the org
    sendChatPushNotifications({
      org: ws.org,
      senderEmail: msg.senderEmail,
      senderName: msg.senderName,
      text: msg.text,
    });

    return res.status(201).json({
      message: serializedMsg,
    });
  } catch (error) {
    return next(error);
  }
});

// --- COMPANY HRM TREE ---
router.get('/company-tree', async (req, res, next) => {
  try {
    const ws = await resolveWorkspace(req, res);
    if (!ws) return undefined;

    const { org, roles, roleMap, deptMap, posMap } = ws;

    const members = org.members.map((m) => {
      const customRole = m.customRole
        ? roleMap.get(m.customRole.toString()) || null
        : null;
      const dept = m.departmentId
        ? deptMap.get(m.departmentId.toString()) || null
        : null;
      const pos = m.positionId
        ? posMap.get(m.positionId.toString()) || null
        : null;
      return {
        email: m.email.toLowerCase(),
        name: m.name || m.email.split('@')[0],
        photoURL: m.photoURL || '',
        role: m.role,
        position: pos?.name || m.position || '',
        departmentId: dept ? dept._id.toString() : null,
        departmentName: dept?.name || '',
        departmentColor: dept?.color || '',
        positionLevel: pos?.level || (m.role === 'owner' ? 120 : m.role === 'admin' ? 110 : 40),
        hrmRole: m.role === 'owner' ? 'super_admin' : m.hrmRole || (m.role === 'admin' ? 'admin' : 'employee'),
        roleLabel: pos?.name || getRoleLabel(m, roleMap),
        customRoleId: customRole ? customRole._id.toString() : null,
        customRoleColor:
          dept?.color ||
          customRole?.color ||
          (m.role === 'owner' ? 'orange' : m.role === 'admin' ? 'indigo' : 'slate'),
        parentRoleId: customRole?.parentRole ? customRole.parentRole.toString() : null,
        canAssignTasks:
          m.role === 'owner' ||
          m.role === 'admin' ||
          Boolean(pos?.canAssignTasks) ||
          Boolean(customRole?.canAssignTasks),
        reportsTo: (m.reportsTo || '').toLowerCase(),
        status: m.user ? 'active' : 'invited',
      };
    });

    const byEmail = new Map(members.map((m) => [m.email, m]));
    const ownerEmail = org.ownerEmail.toLowerCase();

    // Determine effective parentEmail for each non-owner member (prevent cycles!)
    const nodes = members.map((m) => {
      let parentEmail = null;

      if (m.email !== ownerEmail) {
        // 1. Explicit reportsTo manager
        if (m.reportsTo && m.reportsTo !== m.email && byEmail.has(m.reportsTo)) {
          parentEmail = m.reportsTo;
        }
        // 2. Otherwise first holder of parentRole
        if (!parentEmail && m.parentRoleId) {
          const parentHolder = members.find(
            (cand) =>
              cand.email !== m.email && cand.customRoleId === m.parentRoleId
          );
          if (parentHolder) parentEmail = parentHolder.email;
        }
        // 3. Otherwise Department Head / higher-rank member in the same Department!
        if (!parentEmail && m.departmentId) {
          const sameDeptHigher = members
            .filter(
              (cand) =>
                cand.email !== m.email &&
                cand.departmentId === m.departmentId &&
                cand.positionLevel > m.positionLevel
            )
            .sort((a, b) => a.positionLevel - b.positionLevel);
          if (sameDeptHigher.length > 0) parentEmail = sameDeptHigher[0].email;
        }
        // 4. Fallback: attach directly under owner
        if (!parentEmail && byEmail.has(ownerEmail)) {
          parentEmail = ownerEmail;
        }
      }

      return {
        ...m,
        parentEmail,
      };
    });

    return res.status(200).json({
      organization: {
        id: org._id.toString(),
        name: org.name,
        description: org.description,
        memberCount: members.length,
        rolesCount: roles.length,
      },
      nodes,
    });
  } catch (error) {
    return next(error);
  }
});

// Helper: strict task visibility query
// - Self tasks: ONLY visible to the creator (createdByEmail === email)
// - Owner/Admin: sees all non-self org tasks + ONLY their own self tasks
// - Department Head (canAssignTasks): sees own self tasks + assigned/request tasks strictly within their own department subtree (self + assignableMembers)
// - Regular Employee: sees own self tasks + tasks assigned to/created by/requested to them
function buildTaskVisibilityFilter(ws) {
  const email = ws.user.email.toLowerCase();
  const base = { organization: ws.org._id };

  if (ws.context.isOwnerOrAdmin) {
    return {
      ...base,
      $or: [
        { type: 'self', createdByEmail: email },
        { type: { $in: ['assigned', 'request'] } },
      ],
    };
  }

  if (ws.context.canAssignTasks) {
    const deptEmails = [
      email,
      ...ws.context.assignableMembers.map((m) => m.email.toLowerCase()),
    ];
    return {
      ...base,
      $or: [
        { type: 'self', createdByEmail: email },
        {
          type: { $in: ['assigned', 'request'] },
          $or: [
            { assignedToEmail: { $in: deptEmails } },
            { createdByEmail: email },
            { requestedToEmail: email },
          ],
        },
      ],
    };
  }

  return {
    ...base,
    $or: [
      { type: 'self', createdByEmail: email },
      {
        type: { $in: ['assigned', 'request'] },
        $or: [
          { assignedToEmail: email },
          { createdByEmail: email },
          { requestedToEmail: email },
        ],
      },
    ],
  };
}

// --- TASKS, SCHEDULE & UPWARD REQUESTS ---
router.get('/tasks', async (req, res, next) => {
  try {
    const ws = await resolveWorkspace(req, res);
    if (!ws) return undefined;

    const filter = buildTaskVisibilityFilter(ws);

    if (isValidDateISO(req.query.date)) {
      filter.dueDate = req.query.date;
    }

    const limit = req.query.scope === 'recent' ? 8 : 200;
    const tasks = await Task.find(filter)
      .sort({ createdAt: -1 })
      .limit(limit);

    return res.status(200).json({
      tasks: tasks.map((t) => ({
        id: t._id.toString(),
        title: t.title,
        description: t.description,
        type: t.type,
        status: t.status,
        priority: t.priority,
        dueDate: t.dueDate,
        createdByEmail: t.createdByEmail,
        createdByName: t.createdByName,
        assignedToEmail: t.assignedToEmail,
        assignedToName: t.assignedToName,
        requestedToEmail: t.requestedToEmail,
        completedAt: t.completedAt,
        subtasks: (t.subtasks || []).map((s) => ({
          id: s._id.toString(),
          text: s.text,
          done: Boolean(s.done),
        })),
        comments: (t.comments || []).map((c) => ({
          id: c._id.toString(),
          authorEmail: c.authorEmail,
          authorName: c.authorName,
          text: c.text,
          createdAt: c.createdAt,
        })),
        createdAt: t.createdAt,
      })),
    });
  } catch (error) {
    return next(error);
  }
});

router.post('/tasks', async (req, res, next) => {
  try {
    const ws = await resolveWorkspace(req, res);
    if (!ws) return undefined;

    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    const description =
      typeof req.body?.description === 'string'
        ? req.body.description.trim().slice(0, 1000)
        : '';
    const type = ['self', 'assigned', 'request'].includes(req.body?.type)
      ? req.body.type
      : 'self';
    const priority = ['low', 'medium', 'high'].includes(req.body?.priority)
      ? req.body.priority
      : 'medium';
    const dueDate = isValidDateISO(req.body?.dueDate) ? req.body.dueDate : todayISO();

    if (title.length < 2) {
      return res.status(400).json({ error: 'Task title must be at least 2 characters.' });
    }

    const email = ws.user.email.toLowerCase();
    const myName = ws.user.name || email.split('@')[0];

    let assignedToEmail = email;
    let assignedToName = myName;
    let requestedToEmail = '';
    let status = 'todo';

    if (type === 'assigned') {
      if (!ws.context.canAssignTasks) {
        return res.status(403).json({
          error: 'Only Heads, Admins, or the Owner can assign tasks.',
        });
      }
      const targetEmail =
        typeof req.body?.assignedToEmail === 'string'
          ? req.body.assignedToEmail.trim().toLowerCase()
          : '';
      const allowedTarget = ws.context.assignableMembers.find(
        (m) => m.email === targetEmail
      );
      if (!allowedTarget) {
        return res.status(403).json({
          error: 'You can only assign tasks to members under your position.',
        });
      }
      assignedToEmail = allowedTarget.email;
      assignedToName = allowedTarget.name;
    } else if (type === 'request') {
      const requestedRaw =
        typeof req.body?.requestedToEmail === 'string'
          ? req.body.requestedToEmail.trim().toLowerCase()
          : '';
      const fallbackTarget =
        ws.context.upperManagers[0]?.email || ws.org.ownerEmail;
      const targetEmail = requestedRaw || fallbackTarget;
      // Validate requested target actually belongs to the org (bug fix!)
      const validMember = ws.org.members.find((m) => m.email === targetEmail);
      if (!validMember) {
        return res.status(400).json({
          error: 'Requested manager does not belong to this organization.',
        });
      }
      if (validMember.email === email) {
        return res.status(400).json({
          error: 'You cannot send a task request to yourself.',
        });
      }
      requestedToEmail = validMember.email;
      assignedToEmail = email;
      assignedToName = myName;
      status = 'pending_request';
    }

    const task = await Task.create({
      organization: ws.org._id,
      title: title.slice(0, 120),
      description,
      type,
      status,
      priority,
      dueDate,
      createdBy: ws.user._id,
      createdByEmail: email,
      createdByName: myName,
      assignedToEmail,
      assignedToName,
      requestedToEmail,
    });

    if (type === 'assigned') {
      sendPushToEmails({
        recipientEmails: [assignedToEmail],
        title: `New Task Assigned • ${ws.org.name}`,
        body: `${myName} assigned "${task.title}" (Due ${task.dueDate}).`,
        data: { type: 'task_assigned', taskId: task._id.toString() },
      });
    } else if (type === 'request' && requestedToEmail) {
      sendPushToEmails({
        recipientEmails: [requestedToEmail],
        title: `Task Request • ${ws.org.name}`,
        body: `${myName} requested: "${task.title}".`,
        data: { type: 'task_request', taskId: task._id.toString() },
      });
    }

    return res.status(201).json({
      message:
        type === 'request'
          ? 'Task request sent upward.'
          : type === 'assigned'
            ? `Task assigned to ${assignedToName}.`
            : 'Self task added to your schedule.',
      task: {
        id: task._id.toString(),
        title: task.title,
        description: task.description,
        type: task.type,
        status: task.status,
        priority: task.priority,
        dueDate: task.dueDate,
        createdByEmail: task.createdByEmail,
        createdByName: task.createdByName,
        assignedToEmail: task.assignedToEmail,
        assignedToName: task.assignedToName,
        requestedToEmail: task.requestedToEmail,
        completedAt: task.completedAt,
        subtasks: task.subtasks || [],
        comments: task.comments || [],
        createdAt: task.createdAt,
      },
    });
  } catch (error) {
    return next(error);
  }
});

router.patch('/tasks/:taskId', async (req, res, next) => {
  try {
    const ws = await resolveWorkspace(req, res);
    if (!ws) return undefined;

    const { taskId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(taskId)) {
      return res.status(400).json({ error: 'Invalid task ID.' });
    }

    const task = await Task.findOne({ _id: taskId, organization: ws.org._id });
    if (!task) return res.status(404).json({ error: 'Task not found.' });

    const email = ws.user.email.toLowerCase();
    let canManage = false;

    if (task.type === 'self') {
      // Self tasks are strictly private to their creator
      canManage = task.createdByEmail === email;
    } else if (ws.context.isOwnerOrAdmin) {
      canManage = true;
    } else {
      const deptEmails = new Set([
        email,
        ...ws.context.assignableMembers.map((m) => m.email.toLowerCase()),
      ]);
      canManage =
        task.createdByEmail === email ||
        task.assignedToEmail === email ||
        task.requestedToEmail === email ||
        (ws.context.canAssignTasks && deptEmails.has(task.assignedToEmail));
    }

    if (!canManage) {
      return res.status(403).json({ error: 'You cannot modify this task.' });
    }

    const allowedStatuses = [
      'pending_request',
      'todo',
      'in_progress',
      'completed',
      'declined',
    ];
    if (allowedStatuses.includes(req.body?.status)) {
      // Prevent employee from approving/declining their own upward task request (bug fix!)
      if (
        task.type === 'request' &&
        task.status === 'pending_request' &&
        req.body.status !== 'pending_request' &&
        !ws.context.isOwnerOrAdmin &&
        task.requestedToEmail !== email
      ) {
        return res.status(403).json({
          error: 'Only the manager or admin can approve or decline a task request.',
        });
      }
      task.status = req.body.status;
      task.completedAt = req.body.status === 'completed' ? new Date() : null;
    }

    if (typeof req.body?.title === 'string' && req.body.title.trim().length >= 2) {
      task.title = req.body.title.trim().slice(0, 120);
    }
    if (isValidDateISO(req.body?.dueDate)) {
      task.dueDate = req.body.dueDate;
    }
    if (['low', 'medium', 'high'].includes(req.body?.priority)) {
      task.priority = req.body.priority;
    }

    await task.save();
    return res.status(200).json({
      message: 'Task updated.',
      task: {
        id: task._id.toString(),
        title: task.title,
        description: task.description,
        type: task.type,
        status: task.status,
        priority: task.priority,
        dueDate: task.dueDate,
        createdByEmail: task.createdByEmail,
        createdByName: task.createdByName,
        assignedToEmail: task.assignedToEmail,
        assignedToName: task.assignedToName,
        requestedToEmail: task.requestedToEmail,
        completedAt: task.completedAt,
        createdAt: task.createdAt,
      },
    });
  } catch (error) {
    return next(error);
  }
});

router.delete('/tasks/:taskId', async (req, res, next) => {
  try {
    const ws = await resolveWorkspace(req, res);
    if (!ws) return undefined;

    const { taskId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(taskId)) {
      return res.status(400).json({ error: 'Invalid task ID.' });
    }

    const task = await Task.findOne({ _id: taskId, organization: ws.org._id });
    if (!task) return res.status(404).json({ error: 'Task not found.' });

    const email = ws.user.email.toLowerCase();
    const canDelete =
      task.type === 'self'
        ? task.createdByEmail === email
        : ws.context.isOwnerOrAdmin || task.createdByEmail === email;

    if (!canDelete) {
      return res.status(403).json({ error: 'You do not have permission to delete this task.' });
    }

    await task.deleteOne();
    return res.status(200).json({ message: 'Task deleted.' });
  } catch (error) {
    return next(error);
  }
});

// --- ANALYTICS (DAY / WEEK / MONTH) & PERFORMANCE ---
router.get('/analytics', async (req, res, next) => {
  try {
    const ws = await resolveWorkspace(req, res);
    if (!ws) return undefined;

    const range = ['day', 'week', 'month'].includes(req.query.range)
      ? req.query.range
      : 'week';

    const email = ws.user.email.toLowerCase();
    const today = todayISO();

    const taskFilter = buildTaskVisibilityFilter(ws);
    const perfFilter = { organization: ws.org._id };
    if (!ws.context.isOwnerOrAdmin && !ws.context.canAssignTasks) {
      perfFilter.memberEmail = email;
    } else if (!ws.context.isOwnerOrAdmin && ws.context.canAssignTasks) {
      const teamEmails = [
        email,
        ...ws.context.assignableMembers.map((m) => m.email),
      ];
      perfFilter.memberEmail = { $in: teamEmails };
    }

    const [tasks, perfs] = await Promise.all([
      Task.find(taskFilter),
      Performance.find(perfFilter).sort({ createdAt: -1 }),
    ]);

    const buckets = [];
    if (range === 'day') {
      // Last 24h in 4-hour blocks (based on today's tasks created/completed & today's perf)
      const labels = ['00h', '04h', '08h', '12h', '16h', '20h'];
      for (let i = 0; i < 6; i += 1) {
        const startH = i * 4;
        const endH = startH + 4;
        const tasksInBlock = tasks.filter((t) => {
          const h = new Date(t.updatedAt || t.createdAt).getHours();
          return t.dueDate === today && h >= startH && h < endH;
        });
        const completed = tasksInBlock.filter((t) => t.status === 'completed').length;
        const total = tasksInBlock.length;
        const perfItems = perfs.filter((p) => {
          const h = new Date(p.createdAt).getHours();
          return p.periodDate === today && h >= startH && h < endH;
        });
        const avgPerf = perfItems.length
          ? Math.round(perfItems.reduce((s, p) => s + p.score, 0) / perfItems.length)
          : 0;
        buckets.push({ label: labels[i], total, completed, performance: avgPerf });
      }
    } else if (range === 'week') {
      for (let i = 6; i >= 0; i -= 1) {
        const dateStr = addDaysISO(today, -i);
        const dayTasks = tasks.filter((t) => t.dueDate === dateStr);
        const completed = dayTasks.filter((t) => t.status === 'completed').length;
        const dayPerfs = perfs.filter((p) => p.periodDate === dateStr);
        const avgPerf = dayPerfs.length
          ? Math.round(dayPerfs.reduce((s, p) => s + p.score, 0) / dayPerfs.length)
          : 0;
        const dt = new Date(`${dateStr}T00:00:00`);
        const label = dt.toLocaleDateString('en-US', { weekday: 'short' });
        buckets.push({ label, date: dateStr, total: dayTasks.length, completed, performance: avgPerf });
      }
    } else {
      // Month: last 4 weeks
      for (let w = 3; w >= 0; w -= 1) {
        const start = addDaysISO(today, -(w * 7 + 6));
        const end = addDaysISO(today, -(w * 7));
        const weekTasks = tasks.filter((t) => t.dueDate >= start && t.dueDate <= end);
        const completed = weekTasks.filter((t) => t.status === 'completed').length;
        const weekPerfs = perfs.filter((p) => p.periodDate >= start && p.periodDate <= end);
        const avgPerf = weekPerfs.length
          ? Math.round(weekPerfs.reduce((s, p) => s + p.score, 0) / weekPerfs.length)
          : 0;
        buckets.push({
          label: w === 0 ? 'This Wk' : `${w}w ago`,
          total: weekTasks.length,
          completed,
          performance: avgPerf,
        });
      }
    }

    const totalTasks = tasks.length;
    const completedTasks = tasks.filter((t) => t.status === 'completed').length;
    const avgPerformance = perfs.length
      ? Math.round(perfs.reduce((s, p) => s + p.score, 0) / perfs.length)
      : 0;

    return res.status(200).json({
      range,
      summary: {
        totalTasks,
        completedTasks,
        pendingTasks: tasks.filter((t) => ['todo', 'in_progress'].includes(t.status)).length,
        avgPerformance,
        ratingsCount: perfs.length,
      },
      buckets,
      recentRatings: perfs.slice(0, 8).map((p) => ({
        id: p._id.toString(),
        memberEmail: p.memberEmail,
        memberName: p.memberName,
        ratedByName: p.ratedByName,
        score: p.score,
        feedback: p.feedback,
        periodDate: p.periodDate,
      })),
    });
  } catch (error) {
    return next(error);
  }
});

router.post('/performance', async (req, res, next) => {
  try {
    const ws = await resolveWorkspace(req, res);
    if (!ws) return undefined;

    if (!ws.context.isOwnerOrAdmin && !ws.context.canAssignTasks) {
      return res.status(403).json({
        error: 'Only Admin, Owner, or Head can submit performance ratings.',
      });
    }

    const memberEmail =
      typeof req.body?.memberEmail === 'string'
        ? req.body.memberEmail.trim().toLowerCase()
        : '';
    const score = Number(req.body?.score);
    const feedback =
      typeof req.body?.feedback === 'string'
        ? req.body.feedback.trim().slice(0, 500)
        : '';
    const periodDate = isValidDateISO(req.body?.periodDate)
      ? req.body.periodDate
      : todayISO();

    if (!Number.isFinite(score) || score < 1 || score > 100) {
      return res.status(400).json({ error: 'Score must be between 1 and 100.' });
    }

    const allowed = ws.context.assignableMembers.find((m) => m.email === memberEmail);
    if (!allowed) {
      return res.status(403).json({
        error: 'You can only rate members under your position.',
      });
    }

    const perf = await Performance.create({
      organization: ws.org._id,
      memberEmail: allowed.email,
      memberName: allowed.name,
      ratedByEmail: ws.user.email.toLowerCase(),
      ratedByName: ws.user.name || ws.user.email.split('@')[0],
      score: Math.round(score),
      feedback,
      periodDate,
    });

    return res.status(201).json({
      message: `Performance score (${perf.score}/100) saved for ${allowed.name}.`,
      rating: {
        id: perf._id.toString(),
        memberEmail: perf.memberEmail,
        memberName: perf.memberName,
        ratedByName: perf.ratedByName,
        score: perf.score,
        feedback: perf.feedback,
        periodDate: perf.periodDate,
      },
    });
  } catch (error) {
    return next(error);
  }
});

// --- DAILY REPORTS (EMPLOYEE -> HEAD -> ADMIN) ---
router.get('/reports', async (req, res, next) => {
  try {
    const ws = await resolveWorkspace(req, res);
    if (!ws) return undefined;

    const email = ws.user.email.toLowerCase();
    const filter = { organization: ws.org._id };

    if (!ws.context.isOwnerOrAdmin) {
      const subEmails = ws.context.assignableMembers.map((m) => m.email);
      filter.$or = [
        { authorEmail: email },
        { recipientEmail: email },
        ...(subEmails.length > 0 ? [{ authorEmail: { $in: subEmails } }] : []),
      ];
    }

    const reports = await DailyReport.find(filter).sort({ createdAt: -1 }).limit(60);

    return res.status(200).json({
      reports: reports.map((r) => ({
        id: r._id.toString(),
        authorEmail: r.authorEmail,
        authorName: r.authorName,
        authorRoleLabel: r.authorRoleLabel,
        recipientType: r.recipientType,
        recipientEmail: r.recipientEmail,
        reportDate: r.reportDate,
        summary: r.summary,
        nextPlan: r.nextPlan,
        blockers: r.blockers,
        status: r.status,
        feedback: r.feedback,
        reviewedByEmail: r.reviewedByEmail,
        reviewedAt: r.reviewedAt,
        createdAt: r.createdAt,
      })),
    });
  } catch (error) {
    return next(error);
  }
});

router.post('/reports', async (req, res, next) => {
  try {
    const ws = await resolveWorkspace(req, res);
    if (!ws) return undefined;

    const summary =
      typeof req.body?.summary === 'string' ? req.body.summary.trim() : '';
    const nextPlan =
      typeof req.body?.nextPlan === 'string'
        ? req.body.nextPlan.trim().slice(0, 1000)
        : '';
    const blockers =
      typeof req.body?.blockers === 'string'
        ? req.body.blockers.trim().slice(0, 1000)
        : '';
    const reportDate = isValidDateISO(req.body?.reportDate)
      ? req.body.reportDate
      : todayISO();

    if (summary.length < 5) {
      return res.status(400).json({
        error: 'Please enter a short summary of today’s work (at least 5 characters).',
      });
    }

    const target = ws.context.reportRecipient;

    const report = await DailyReport.create({
      organization: ws.org._id,
      author: ws.user._id,
      authorEmail: ws.user.email.toLowerCase(),
      authorName: ws.user.name || ws.user.email.split('@')[0],
      authorRoleLabel: ws.context.myRoleLabel,
      recipientType: target.type,
      recipientEmail: target.email,
      reportDate,
      summary: summary.slice(0, 2000),
      nextPlan,
      blockers,
      status: 'submitted',
    });

    return res.status(201).json({
      message: `Daily report sent to ${target.type === 'head' ? target.name : 'Admin / Owner'}.`,
      report: {
        id: report._id.toString(),
        authorEmail: report.authorEmail,
        authorName: report.authorName,
        authorRoleLabel: report.authorRoleLabel,
        recipientType: report.recipientType,
        recipientEmail: report.recipientEmail,
        reportDate: report.reportDate,
        summary: report.summary,
        nextPlan: report.nextPlan,
        blockers: report.blockers,
        status: report.status,
        feedback: report.feedback,
        createdAt: report.createdAt,
      },
    });
  } catch (error) {
    return next(error);
  }
});

router.patch('/reports/:reportId/review', async (req, res, next) => {
  try {
    const ws = await resolveWorkspace(req, res);
    if (!ws) return undefined;

    const { reportId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(reportId)) {
      return res.status(400).json({ error: 'Invalid report ID.' });
    }

    const report = await DailyReport.findOne({
      _id: reportId,
      organization: ws.org._id,
    });
    if (!report) return res.status(404).json({ error: 'Report not found.' });

    const email = ws.user.email.toLowerCase();
    const canReview =
      ws.context.isOwnerOrAdmin ||
      report.recipientEmail === email ||
      ws.context.assignableMembers.some((m) => m.email === report.authorEmail);

    if (!canReview) {
      return res.status(403).json({ error: 'You cannot review this report.' });
    }

    report.status = 'reviewed';
    report.feedback =
      typeof req.body?.feedback === 'string'
        ? req.body.feedback.trim().slice(0, 500)
        : '';
    report.reviewedByEmail = email;
    report.reviewedAt = new Date();
    await report.save();

    return res.status(200).json({ message: 'Report marked as reviewed.' });
  } catch (error) {
    return next(error);
  }
});

// --- ATTENDANCE & LOGIN ACTIVITY ---
router.post('/attendance/login', async (req, res, next) => {
  try {
    const ws = await resolveWorkspace(req, res);
    if (!ws) return undefined;

    const date = todayISO();
    const email = ws.user.email.toLowerCase();
    const now = new Date();

    let record = await Attendance.findOne({
      organization: ws.org._id,
      userEmail: email,
      date,
    });

    if (record) {
      record.lastLoginAt = now;
      record.loginCount += 1;
      record.userName = ws.user.name || email.split('@')[0];
      record.userPhotoURL = ws.user.photoURL || record.userPhotoURL;
      await record.save();
    } else {
      record = await Attendance.create({
        organization: ws.org._id,
        user: ws.user._id,
        userEmail: email,
        userName: ws.user.name || email.split('@')[0],
        userPhotoURL: ws.user.photoURL || '',
        date,
        checkInAt: now,
        lastLoginAt: now,
        status: 'present',
        loginCount: 1,
        durationMinutes: 0,
      });
    }

    return res.status(200).json({
      record: {
        id: record._id.toString(),
        userEmail: record.userEmail,
        userName: record.userName,
        userPhotoURL: record.userPhotoURL,
        date: record.date,
        checkInAt: record.checkInAt,
        checkOutAt: record.checkOutAt,
        lastLoginAt: record.lastLoginAt,
        status: record.status,
        loginCount: record.loginCount,
        durationMinutes: record.durationMinutes,
      },
    });
  } catch (error) {
    return next(error);
  }
});

router.post('/attendance/checkout', async (req, res, next) => {
  try {
    const ws = await resolveWorkspace(req, res);
    if (!ws) return undefined;

    const date = todayISO();
    const email = ws.user.email.toLowerCase();
    const now = new Date();

    let record = await Attendance.findOne({
      organization: ws.org._id,
      userEmail: email,
      date,
    });

    if (!record) {
      record = await Attendance.create({
        organization: ws.org._id,
        user: ws.user._id,
        userEmail: email,
        userName: ws.user.name || email.split('@')[0],
        userPhotoURL: ws.user.photoURL || '',
        date,
        checkInAt: now,
        checkOutAt: now,
        lastLoginAt: now,
        status: 'checked_out',
        loginCount: 1,
        durationMinutes: 0,
      });
    } else {
      record.checkOutAt = now;
      record.status = 'checked_out';
      record.durationMinutes = Math.max(
        0,
        Math.round((now.getTime() - new Date(record.checkInAt).getTime()) / 60000)
      );
      await record.save();
    }

    return res.status(200).json({
      message: 'Checked out for today.',
      record: {
        id: record._id.toString(),
        userEmail: record.userEmail,
        userName: record.userName,
        userPhotoURL: record.userPhotoURL,
        date: record.date,
        checkInAt: record.checkInAt,
        checkOutAt: record.checkOutAt,
        lastLoginAt: record.lastLoginAt,
        status: record.status,
        loginCount: record.loginCount,
        durationMinutes: record.durationMinutes,
      },
    });
  } catch (error) {
    return next(error);
  }
});

router.get('/attendance', async (req, res, next) => {
  try {
    const ws = await resolveWorkspace(req, res);
    if (!ws) return undefined;

    const filter = { organization: ws.org._id };
    if (isValidDateISO(req.query.date)) {
      filter.date = req.query.date;
    }
    if (!ws.context.isOwnerOrAdmin) {
      filter.userEmail = ws.user.email.toLowerCase();
    }

    const records = await Attendance.find(filter)
      .sort({ date: -1, lastLoginAt: -1 })
      .limit(100);

    return res.status(200).json({
      records: records.map((r) => ({
        id: r._id.toString(),
        userEmail: r.userEmail,
        userName: r.userName,
        userPhotoURL: r.userPhotoURL,
        date: r.date,
        checkInAt: r.checkInAt,
        checkOutAt: r.checkOutAt,
        lastLoginAt: r.lastLoginAt,
        status: r.status,
        loginCount: r.loginCount,
        durationMinutes: r.durationMinutes,
      })),
    });
  } catch (error) {
    return next(error);
  }
});

// --- ATTENDANCE CSV EXPORT (Admin / Owner) ---
router.get('/attendance/export', async (req, res, next) => {
  try {
    const ws = await resolveWorkspace(req, res);
    if (!ws) return undefined;

    if (!ws.context.isOwnerOrAdmin) {
      return res.status(403).json({ error: 'Only Admin or Owner can export attendance CSV.' });
    }

    const filter = { organization: ws.org._id };
    if (isValidDateISO(req.query.date)) filter.date = req.query.date;
    const records = await Attendance.find(filter).sort({ date: -1, userName: 1 }).limit(1000);

    const escapeCsv = (val) => {
      const s = String(val ?? '');
      const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
      return `"${safe.replace(/"/g, '""')}"`;
    };
    const header = ['Name', 'Email', 'Date', 'Check-In', 'Last Login', 'Check-Out', 'Login Count', 'Duration (min)', 'Status'];
    const rows = records.map((r) => [
      escapeCsv(r.userName),
      escapeCsv(r.userEmail),
      escapeCsv(r.date),
      escapeCsv(r.checkInAt ? new Date(r.checkInAt).toISOString() : ''),
      escapeCsv(r.lastLoginAt ? new Date(r.lastLoginAt).toISOString() : ''),
      escapeCsv(r.checkOutAt ? new Date(r.checkOutAt).toISOString() : ''),
      r.loginCount || 0,
      r.durationMinutes || 0,
      escapeCsv(r.status),
    ].join(','));

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="attendance-${todayISO()}.csv"`);
    return res.status(200).send([header.join(','), ...rows].join('\n'));
  } catch (error) {
    return next(error);
  }
});

// Helper: enforce private self-task & department isolation for subtasks/comments (IDOR fix!)
function canAccessTask(task, ws) {
  const email = ws.user.email.toLowerCase();
  if (task.type === 'self') {
    return task.createdByEmail === email;
  }
  if (ws.context.isOwnerOrAdmin) return true;
  if (
    task.createdByEmail === email ||
    task.assignedToEmail === email ||
    task.requestedToEmail === email
  ) {
    return true;
  }
  if (ws.context.canAssignTasks) {
    const deptEmails = new Set(
      ws.context.assignableMembers.map((m) => m.email.toLowerCase())
    );
    return deptEmails.has(task.assignedToEmail);
  }
  return false;
}

// --- TASK SUBTASKS & COMMENTS ---
router.post('/tasks/:taskId/subtasks', async (req, res, next) => {
  try {
    const ws = await resolveWorkspace(req, res);
    if (!ws) return undefined;
    if (!mongoose.Types.ObjectId.isValid(req.params.taskId)) {
      return res.status(400).json({ error: 'Invalid task ID.' });
    }
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text) return res.status(400).json({ error: 'Subtask text is required.' });

    const task = await Task.findOne({ _id: req.params.taskId, organization: ws.org._id });
    if (!task) return res.status(404).json({ error: 'Task not found.' });
    if (!canAccessTask(task, ws)) {
      return res.status(403).json({ error: 'You do not have access to this task.' });
    }

    task.subtasks.push({ text: text.slice(0, 140), done: false });
    await task.save();
    return res.status(201).json({
      subtasks: task.subtasks.map((s) => ({ id: s._id.toString(), text: s.text, done: s.done })),
    });
  } catch (error) {
    return next(error);
  }
});

router.patch('/tasks/:taskId/subtasks/:subtaskId', async (req, res, next) => {
  try {
    const ws = await resolveWorkspace(req, res);
    if (!ws) return undefined;
    if (
      !mongoose.Types.ObjectId.isValid(req.params.taskId) ||
      !mongoose.Types.ObjectId.isValid(req.params.subtaskId)
    ) {
      return res.status(400).json({ error: 'Invalid task or subtask ID.' });
    }
    const task = await Task.findOne({ _id: req.params.taskId, organization: ws.org._id });
    if (!task) return res.status(404).json({ error: 'Task not found.' });
    if (!canAccessTask(task, ws)) {
      return res.status(403).json({ error: 'You do not have access to this task.' });
    }

    const sub = task.subtasks.id(req.params.subtaskId);
    if (!sub) return res.status(404).json({ error: 'Subtask not found.' });
    sub.done = Boolean(req.body?.done);
    await task.save();
    return res.status(200).json({
      subtasks: task.subtasks.map((s) => ({ id: s._id.toString(), text: s.text, done: s.done })),
    });
  } catch (error) {
    return next(error);
  }
});

router.post('/tasks/:taskId/comments', async (req, res, next) => {
  try {
    const ws = await resolveWorkspace(req, res);
    if (!ws) return undefined;
    if (!mongoose.Types.ObjectId.isValid(req.params.taskId)) {
      return res.status(400).json({ error: 'Invalid task ID.' });
    }
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text) return res.status(400).json({ error: 'Comment cannot be empty.' });

    const task = await Task.findOne({ _id: req.params.taskId, organization: ws.org._id });
    if (!task) return res.status(404).json({ error: 'Task not found.' });
    if (!canAccessTask(task, ws)) {
      return res.status(403).json({ error: 'You do not have access to this task.' });
    }

    task.comments.push({
      authorEmail: ws.user.email.toLowerCase(),
      authorName: ws.user.name || ws.user.email.split('@')[0],
      text: text.slice(0, 600),
      createdAt: new Date(),
    });
    await task.save();
    return res.status(201).json({
      comments: task.comments.map((c) => ({
        id: c._id.toString(),
        authorEmail: c.authorEmail,
        authorName: c.authorName,
        text: c.text,
        createdAt: c.createdAt,
      })),
    });
  } catch (error) {
    return next(error);
  }
});

// --- DELETE DAILY REPORT ---
router.delete('/reports/:reportId', async (req, res, next) => {
  try {
    const ws = await resolveWorkspace(req, res);
    if (!ws) return undefined;
    if (!mongoose.Types.ObjectId.isValid(req.params.reportId)) {
      return res.status(400).json({ error: 'Invalid report ID.' });
    }
    const report = await DailyReport.findOne({
      _id: req.params.reportId,
      organization: ws.org._id,
    });
    if (!report) return res.status(404).json({ error: 'Report not found.' });
    const email = ws.user.email.toLowerCase();
    if (!ws.context.isOwnerOrAdmin && report.authorEmail !== email) {
      return res.status(403).json({ error: 'Only the author or admin can delete this report.' });
    }
    await report.deleteOne();
    logAudit({
      organizationId: ws.org._id,
      actorEmail: email,
      actorName: ws.user.name,
      action: 'DELETE_DAILY_REPORT',
      module: 'reports',
      target: report.reportDate,
    });
    return res.status(200).json({ message: 'Report deleted.' });
  } catch (error) {
    return next(error);
  }
});

// --- AUDIT LOGS (Owner / Admin) ---
router.get('/audit-logs', async (req, res, next) => {
  try {
    const ws = await resolveWorkspace(req, res);
    if (!ws) return undefined;
    if (!ws.context.isOwnerOrAdmin) {
      return res.status(403).json({ error: 'Only Owner or Admin can view audit logs.' });
    }
    const logs = await AuditLog.find({ organization: ws.org._id })
      .sort({ createdAt: -1 })
      .limit(120);
    return res.status(200).json({
      logs: logs.map((l) => ({
        id: l._id.toString(),
        actorEmail: l.actorEmail,
        actorName: l.actorName,
        action: l.action,
        module: l.module,
        target: l.target,
        details: l.details,
        createdAt: l.createdAt,
      })),
    });
  } catch (error) {
    return next(error);
  }
});

// --- GLOBAL SEARCH (Cmd+K) ---
router.get('/search', async (req, res, next) => {
  try {
    const ws = await resolveWorkspace(req, res);
    if (!ws) return undefined;

    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (!q) {
      return res.status(200).json({ members: [], tasks: [], files: [], reports: [], hiring: [] });
    }
    const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');

    const members = ws.org.members
      .filter((m) => rx.test(m.name || '') || rx.test(m.email || '') || rx.test(m.position || ''))
      .slice(0, 6)
      .map((m) => ({
        email: m.email,
        name: m.name || m.email.split('@')[0],
        position: m.position || m.role,
      }));

    const taskFilter = buildTaskVisibilityFilter(ws);
    const [tasks, files, reports, hiring] = await Promise.all([
      Task.find({ $and: [taskFilter, { $or: [{ title: rx }, { description: rx }] }] })
        .sort({ createdAt: -1 })
        .limit(6),
      ProjectItem.find({ organization: ws.org._id, name: rx })
        .sort({ createdAt: -1 })
        .limit(6),
      DailyReport.find({
        organization: ws.org._id,
        $or: [{ summary: rx }, { authorName: rx }],
      })
        .sort({ createdAt: -1 })
        .limit(5),
      ws.context.isOwnerOrAdmin
        ? HiringItem.find({ organization: ws.org._id, $or: [{ title: rx }, { candidateName: rx }] }).limit(5)
        : Promise.resolve([]),
    ]);

    return res.status(200).json({
      members,
      tasks: tasks.map((t) => ({ id: t._id.toString(), title: t.title, status: t.status, dueDate: t.dueDate })),
      files: files
        .filter((f) => ws.context.isOwnerOrAdmin || f.visibility === 'org' || f.createdByEmail === ws.user.email.toLowerCase())
        .map((f) => ({ id: f._id.toString(), name: f.name, kind: f.kind })),
      reports: reports
        .filter((r) => ws.context.isOwnerOrAdmin || r.authorEmail === ws.user.email.toLowerCase() || r.recipientEmail === ws.user.email.toLowerCase())
        .map((r) => ({ id: r._id.toString(), authorName: r.authorName, reportDate: r.reportDate })),
      hiring: hiring.map((h) => ({ id: h._id.toString(), title: h.title, kind: h.kind })),
    });
  } catch (error) {
    return next(error);
  }
});

module.exports = router;
