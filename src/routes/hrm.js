const express = require('express');
const mongoose = require('mongoose');
const User = require('../models/User');
const Organization = require('../models/Organization');
const Department = require('../models/Department');
const Position = require('../models/Position');
const PermissionMatrix = require('../models/PermissionMatrix');
const LeaveRequest = require('../models/LeaveRequest');
const HiringItem = require('../models/HiringItem');
const { requireAuth } = require('../middleware/auth');
const { logAudit } = require('../utils/audit');
const { sendPushToEmails } = require('../utils/push');

const router = express.Router();

function resolveMemberHrmRole(org, member) {
  if (!member) return 'employee';
  if (member.email === org.ownerEmail || member.role === 'owner') {
    return 'super_admin';
  }
  if (member.hrmRole) return member.hrmRole;
  return member.role === 'admin' ? 'admin' : 'employee';
}

async function ensureSeeded(orgId, userId) {
  let matrixDoc = await PermissionMatrix.findOne({ organization: orgId });
  if (!matrixDoc) {
    matrixDoc = await PermissionMatrix.create({
      organization: orgId,
      matrix: JSON.parse(JSON.stringify(PermissionMatrix.DEFAULT_MATRIX)),
      customRoles: [],
    });
  } else {
    // Backfill newly added module keys (e.g. rolesAndAccess, projectsAndFiles) into existing orgs
    let changed = false;
    const nextMatrix = JSON.parse(JSON.stringify(matrixDoc.matrix || {}));
    for (const roleKey of PermissionMatrix.HRM_ROLE_KEYS) {
      if (!nextMatrix[roleKey]) {
        nextMatrix[roleKey] = JSON.parse(
          JSON.stringify(PermissionMatrix.DEFAULT_MATRIX[roleKey])
        );
        changed = true;
      } else {
        const defaults = PermissionMatrix.DEFAULT_MATRIX[roleKey];
        for (const mod of PermissionMatrix.MODULES_META) {
          if (typeof nextMatrix[roleKey][mod.key] === 'undefined') {
            nextMatrix[roleKey][mod.key] = defaults[mod.key];
            changed = true;
          }
        }
      }
    }
    if (changed) {
      matrixDoc.matrix = nextMatrix;
      matrixDoc.markModified('matrix');
      await matrixDoc.save();
    }
  }

  const posCount = await Position.countDocuments({ organization: orgId });
  if (posCount === 0) {
    await Position.insertMany(
      Position.DEFAULT_POSITIONS.map((p) => ({
        ...p,
        organization: orgId,
        createdBy: userId,
      }))
    );
  }

  return matrixDoc;
}

async function resolveHrmContext(req, res) {
  const user = await User.findOne({ firebaseUid: req.firebaseUser.uid });
  if (!user) {
    res.status(404).json({ error: 'User profile not found.' });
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

  const email = user.email.toLowerCase();
  const member = org.members.find((m) => m.email === email);
  const myHrmRole = resolveMemberHrmRole(org, member);
  const matrixDoc = await ensureSeeded(org._id, user._id);
  const matrix = matrixDoc.matrix || PermissionMatrix.DEFAULT_MATRIX;
  const myPermissions =
    matrix[myHrmRole] || PermissionMatrix.DEFAULT_MATRIX[myHrmRole] || {};

  const [departments, positions] = await Promise.all([
    Department.find({ organization: org._id }).sort({ name: 1 }),
    Position.find({ organization: org._id }).sort({ level: -1, name: 1 }),
  ]);

  return {
    user,
    org,
    member,
    myHrmRole,
    myDepartmentId: member?.departmentId ? member.departmentId.toString() : null,
    myPermissions,
    matrixDoc,
    matrix,
    departments,
    positions,
  };
}

function serializeDepartment(d) {
  return {
    id: d._id.toString(),
    name: d.name,
    description: d.description || '',
    color: d.color || 'orange',
    headEmail: d.headEmail || '',
    createdAt: d.createdAt,
  };
}

function serializePosition(p) {
  return {
    id: p._id.toString(),
    name: p.name,
    level: p.level,
    canAssignTasks: Boolean(p.canAssignTasks),
    description: p.description || '',
    createdAt: p.createdAt,
  };
}

router.use(requireAuth);

// --- OVERVIEW ---
router.get('/overview', async (req, res, next) => {
  try {
    const ctx = await resolveHrmContext(req, res);
    if (!ctx) return undefined;

    const customRoles = ctx.matrixDoc.customRoles || [];
    const roleKeys = [
      ...PermissionMatrix.HRM_ROLE_KEYS,
      ...customRoles.map((r) => r.key),
    ];
    const roleLabels = { ...PermissionMatrix.HRM_ROLE_LABELS };
    for (const r of customRoles) {
      roleLabels[r.key] = r.label;
    }

    return res.status(200).json({
      roleKeys,
      coreRoleKeys: PermissionMatrix.HRM_ROLE_KEYS,
      roleLabels,
      modulesMeta: PermissionMatrix.MODULES_META,
      matrix: ctx.matrix,
      myHrmRole: ctx.myHrmRole,
      myPermissions: ctx.myPermissions,
      myDepartmentId: ctx.myDepartmentId,
      departments: ctx.departments.map(serializeDepartment),
      positions: ctx.positions.map(serializePosition),
    });
  } catch (error) {
    return next(error);
  }
});

// --- DEPARTMENTS ---
router.post('/departments', async (req, res, next) => {
  try {
    const ctx = await resolveHrmContext(req, res);
    if (!ctx) return undefined;

    if (
      ctx.myHrmRole !== 'super_admin' &&
      ctx.myHrmRole !== 'admin' &&
      ctx.myPermissions.departmentManagement !== 'Yes'
    ) {
      return res.status(403).json({
        error: 'You do not have permission to create departments.',
      });
    }

    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (name.length < 2) {
      return res.status(400).json({ error: 'Department name must be at least 2 characters.' });
    }

    const exists = await Department.findOne({
      organization: ctx.org._id,
      name: { $regex: `^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' },
    });
    if (exists) {
      return res.status(409).json({ error: `Department "${name}" already exists.` });
    }

    const allowedColors = ['orange', 'indigo', 'emerald', 'sky', 'rose', 'amber', 'slate'];
    const color = allowedColors.includes(req.body?.color) ? req.body.color : 'orange';

    const dept = await Department.create({
      organization: ctx.org._id,
      name: name.slice(0, 60),
      description: typeof req.body?.description === 'string' ? req.body.description.trim().slice(0, 240) : '',
      color,
      headEmail: typeof req.body?.headEmail === 'string' ? req.body.headEmail.trim().toLowerCase() : '',
      createdBy: ctx.user._id,
    });

    return res.status(201).json({
      message: `Department "${dept.name}" created.`,
      department: serializeDepartment(dept),
    });
  } catch (error) {
    return next(error);
  }
});

router.patch('/departments/:id', async (req, res, next) => {
  try {
    const ctx = await resolveHrmContext(req, res);
    if (!ctx) return undefined;

    if (
      ctx.myHrmRole !== 'super_admin' &&
      ctx.myHrmRole !== 'admin' &&
      ctx.myPermissions.departmentManagement !== 'Yes'
    ) {
      return res.status(403).json({ error: 'Permission denied.' });
    }

    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid department ID.' });
    }

    const dept = await Department.findOne({
      _id: req.params.id,
      organization: ctx.org._id,
    });
    if (!dept) return res.status(404).json({ error: 'Department not found.' });

    if (typeof req.body?.name === 'string' && req.body.name.trim().length >= 2) {
      dept.name = req.body.name.trim().slice(0, 60);
    }
    if (typeof req.body?.description === 'string') {
      dept.description = req.body.description.trim().slice(0, 240);
    }
    if (typeof req.body?.headEmail === 'string') {
      dept.headEmail = req.body.headEmail.trim().toLowerCase();
    }
    const allowedColors = ['orange', 'indigo', 'emerald', 'sky', 'rose', 'amber', 'slate'];
    if (allowedColors.includes(req.body?.color)) {
      dept.color = req.body.color;
    }

    await dept.save();
    return res.status(200).json({
      message: `Department "${dept.name}" updated.`,
      department: serializeDepartment(dept),
    });
  } catch (error) {
    return next(error);
  }
});

router.delete('/departments/:id', async (req, res, next) => {
  try {
    const ctx = await resolveHrmContext(req, res);
    if (!ctx) return undefined;

    if (
      ctx.myHrmRole !== 'super_admin' &&
      ctx.myHrmRole !== 'admin' &&
      ctx.myPermissions.departmentManagement !== 'Yes'
    ) {
      return res.status(403).json({ error: 'Permission denied.' });
    }

    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid department ID.' });
    }

    const dept = await Department.findOneAndDelete({
      _id: req.params.id,
      organization: ctx.org._id,
    });
    if (!dept) return res.status(404).json({ error: 'Department not found.' });

    for (const m of ctx.org.members) {
      if (m.departmentId && m.departmentId.toString() === dept._id.toString()) {
        m.departmentId = null;
      }
    }
    await ctx.org.save();

    logAudit({
      organizationId: ctx.org._id,
      actorEmail: ctx.user.email,
      actorName: ctx.user.name,
      action: 'DELETE_DEPARTMENT',
      module: 'departments',
      target: dept.name,
    });

    return res.status(200).json({ message: `Department "${dept.name}" deleted.` });
  } catch (error) {
    return next(error);
  }
});

// --- POSITIONS / DESIGNATIONS ---
router.post('/positions', async (req, res, next) => {
  try {
    const ctx = await resolveHrmContext(req, res);
    if (!ctx) return undefined;

    if (
      ctx.myHrmRole !== 'super_admin' &&
      ctx.myHrmRole !== 'admin' &&
      ctx.myPermissions.designationManagement !== 'Yes'
    ) {
      return res.status(403).json({
        error: 'You do not have permission to create positions.',
      });
    }

    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (name.length < 2) {
      return res.status(400).json({ error: 'Position name must be at least 2 characters.' });
    }

    const exists = await Position.findOne({
      organization: ctx.org._id,
      name: { $regex: `^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' },
    });
    if (exists) {
      return res.status(409).json({ error: `Position "${name}" already exists.` });
    }

    const levelNum = Number(req.body?.level);
    const level = Number.isFinite(levelNum) ? Math.min(100, Math.max(1, Math.round(levelNum))) : 40;

    const pos = await Position.create({
      organization: ctx.org._id,
      name: name.slice(0, 60),
      level,
      canAssignTasks: Boolean(req.body?.canAssignTasks),
      description: typeof req.body?.description === 'string' ? req.body.description.trim().slice(0, 200) : '',
      createdBy: ctx.user._id,
    });

    return res.status(201).json({
      message: `Position "${pos.name}" created.`,
      position: serializePosition(pos),
    });
  } catch (error) {
    return next(error);
  }
});

router.delete('/positions/:id', async (req, res, next) => {
  try {
    const ctx = await resolveHrmContext(req, res);
    if (!ctx) return undefined;

    if (
      ctx.myHrmRole !== 'super_admin' &&
      ctx.myHrmRole !== 'admin' &&
      ctx.myPermissions.designationManagement !== 'Yes'
    ) {
      return res.status(403).json({ error: 'Permission denied.' });
    }

    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid position ID.' });
    }

    const pos = await Position.findOneAndDelete({
      _id: req.params.id,
      organization: ctx.org._id,
    });
    if (!pos) return res.status(404).json({ error: 'Position not found.' });

    for (const m of ctx.org.members) {
      if (m.positionId && m.positionId.toString() === pos._id.toString()) {
        m.positionId = null;
      }
    }
    await ctx.org.save();

    logAudit({
      organizationId: ctx.org._id,
      actorEmail: ctx.user.email,
      actorName: ctx.user.name,
      action: 'DELETE_POSITION',
      module: 'positions',
      target: pos.name,
    });

    return res.status(200).json({ message: `Position "${pos.name}" deleted.` });
  } catch (error) {
    return next(error);
  }
});

// --- PERMISSION MATRIX (Super Admin editable) ---
router.patch('/matrix', async (req, res, next) => {
  try {
    const ctx = await resolveHrmContext(req, res);
    if (!ctx) return undefined;

    if (ctx.myHrmRole !== 'super_admin' && ctx.myHrmRole !== 'admin') {
      return res.status(403).json({
        error: 'Only Super Admin or Admin can modify the permission matrix.',
      });
    }

    const { roleKey, moduleKey, value } = req.body || {};
    const validRoleKeys = [
      ...PermissionMatrix.HRM_ROLE_KEYS,
      ...(ctx.matrixDoc.customRoles || []).map((r) => r.key),
    ];
    if (!validRoleKeys.includes(roleKey)) {
      return res.status(400).json({ error: 'Invalid role key.' });
    }

    const mod = PermissionMatrix.MODULES_META.find((m) => m.key === moduleKey);
    if (!mod || !mod.options.includes(value)) {
      return res.status(400).json({ error: 'Invalid module or permission value.' });
    }

    const nextMatrix = JSON.parse(JSON.stringify(ctx.matrix));
    if (!nextMatrix[roleKey]) nextMatrix[roleKey] = {};
    nextMatrix[roleKey][moduleKey] = value;

    ctx.matrixDoc.matrix = nextMatrix;
    ctx.matrixDoc.markModified('matrix');
    await ctx.matrixDoc.save();

    const customLabel = (ctx.matrixDoc.customRoles || []).find(
      (r) => r.key === roleKey
    )?.label;

    return res.status(200).json({
      message: `Updated ${mod.label} for ${PermissionMatrix.HRM_ROLE_LABELS[roleKey] || customLabel || roleKey}.`,
      matrix: ctx.matrixDoc.matrix,
    });
  } catch (error) {
    return next(error);
  }
});

// Add a custom role column to the permission matrix
router.post('/matrix/roles', async (req, res, next) => {
  try {
    const ctx = await resolveHrmContext(req, res);
    if (!ctx) return undefined;

    if (ctx.myHrmRole !== 'super_admin' && ctx.myHrmRole !== 'admin') {
      return res.status(403).json({
        error: 'Only Super Admin or Admin can add roles to the matrix.',
      });
    }

    const label = typeof req.body?.label === 'string' ? req.body.label.trim() : '';
    if (label.length < 2 || label.length > 40) {
      return res.status(400).json({
        error: 'Role name must be between 2 and 40 characters.',
      });
    }

    const key = label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');

    if (!key) {
      return res.status(400).json({ error: 'Invalid role name.' });
    }

    const existingKeys = [
      ...PermissionMatrix.HRM_ROLE_KEYS,
      ...(ctx.matrixDoc.customRoles || []).map((r) => r.key),
    ];
    if (existingKeys.includes(key)) {
      return res.status(409).json({ error: `Role "${label}" already exists.` });
    }

    ctx.matrixDoc.customRoles = [
      ...(ctx.matrixDoc.customRoles || []),
      { key, label },
    ];

    const nextMatrix = JSON.parse(JSON.stringify(ctx.matrix));
    nextMatrix[key] = JSON.parse(
      JSON.stringify(PermissionMatrix.DEFAULT_MATRIX.employee)
    );
    ctx.matrixDoc.matrix = nextMatrix;
    ctx.matrixDoc.markModified('matrix');
    await ctx.matrixDoc.save();

    return res.status(201).json({
      message: `Added role "${label}" to permission matrix.`,
      role: { key, label },
    });
  } catch (error) {
    return next(error);
  }
});

// Delete a custom role column from the permission matrix
router.delete('/matrix/roles/:roleKey', async (req, res, next) => {
  try {
    const ctx = await resolveHrmContext(req, res);
    if (!ctx) return undefined;

    if (ctx.myHrmRole !== 'super_admin' && ctx.myHrmRole !== 'admin') {
      return res.status(403).json({
        error: 'Only Super Admin or Admin can remove matrix roles.',
      });
    }

    const roleKey = req.params.roleKey;
    if (PermissionMatrix.HRM_ROLE_KEYS.includes(roleKey)) {
      return res.status(400).json({ error: 'Core roles cannot be deleted.' });
    }

    ctx.matrixDoc.customRoles = (ctx.matrixDoc.customRoles || []).filter(
      (r) => r.key !== roleKey
    );
    const nextMatrix = JSON.parse(JSON.stringify(ctx.matrix));
    delete nextMatrix[roleKey];
    ctx.matrixDoc.matrix = nextMatrix;
    ctx.matrixDoc.markModified('matrix');
    await ctx.matrixDoc.save();

    // Reset any member using that deleted role back to employee
    for (const m of ctx.org.members) {
      if (m.hrmRole === roleKey) m.hrmRole = 'employee';
    }
    await ctx.org.save();

    return res.status(200).json({ message: 'Custom role removed.' });
  } catch (error) {
    return next(error);
  }
});

// One-click grant Admin full access across every module in the org matrix
router.post('/matrix/grant-admin-full', async (req, res, next) => {
  try {
    const ctx = await resolveHrmContext(req, res);
    if (!ctx) return undefined;

    if (ctx.myHrmRole !== 'super_admin' && ctx.myHrmRole !== 'admin') {
      return res.status(403).json({ error: 'Only Super Admin or Admin can do this.' });
    }

    const nextMatrix = JSON.parse(JSON.stringify(ctx.matrix));
    nextMatrix.admin = JSON.parse(
      JSON.stringify(PermissionMatrix.DEFAULT_MATRIX.admin)
    );
    ctx.matrixDoc.matrix = nextMatrix;
    ctx.matrixDoc.markModified('matrix');
    await ctx.matrixDoc.save();

    return res.status(200).json({
      message: 'Admin now has full access across all modules.',
      matrix: ctx.matrixDoc.matrix,
    });
  } catch (error) {
    return next(error);
  }
});

// --- ASSIGN MEMBER DEPARTMENT / POSITION / HRM ROLE ---
router.patch('/members/:email', async (req, res, next) => {
  try {
    const ctx = await resolveHrmContext(req, res);
    if (!ctx) return undefined;

    const canEdit =
      ctx.myHrmRole === 'super_admin' || ctx.myHrmRole === 'admin';

    if (!canEdit) {
      return res.status(403).json({
        error: 'Only Admin or Super Admin can edit member department, position, or role.',
      });
    }

    const targetEmail = decodeURIComponent(req.params.email || '').trim().toLowerCase();
    const target = ctx.org.members.find((m) => m.email === targetEmail);
    if (!target) {
      return res.status(404).json({ error: 'Member not found.' });
    }

    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'departmentId')) {
      const val = req.body.departmentId;
      if (!val) {
        target.departmentId = null;
      } else if (mongoose.Types.ObjectId.isValid(val)) {
        const foundDept = ctx.departments.find((d) => d._id.toString() === val);
        if (!foundDept) {
          return res.status(404).json({ error: 'Department not found in this organization.' });
        }
        target.departmentId = foundDept._id;
      } else {
        return res.status(400).json({ error: 'Invalid department ID.' });
      }
    }

    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'positionId')) {
      const val = req.body.positionId;
      if (!val) {
        target.positionId = null;
      } else if (mongoose.Types.ObjectId.isValid(val)) {
        const foundPos = ctx.positions.find((p) => p._id.toString() === val);
        if (!foundPos) {
          return res.status(404).json({ error: 'Position not found in this organization.' });
        }
        target.positionId = foundPos._id;
        target.position = foundPos.name;
      } else {
        return res.status(400).json({ error: 'Invalid position ID.' });
      }
    }

    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'hrmRole')) {
      const nextRole = req.body.hrmRole;
      if (target.role === 'owner' || target.email === ctx.org.ownerEmail) {
        return res.status(400).json({ error: 'Owner must remain Super Admin.' });
      }
      if (nextRole === 'super_admin') {
        return res.status(403).json({
          error: 'Use Transfer Ownership in Settings to assign Super Admin.',
        });
      }
      if (
        ctx.myHrmRole !== 'super_admin' &&
        (target.role === 'admin' || nextRole === 'admin')
      ) {
        return res.status(403).json({
          error: 'Only the Owner (Super Admin) can promote or demote Admins.',
        });
      }
      const validRoleKeys = [
        ...PermissionMatrix.HRM_ROLE_KEYS.filter((k) => k !== 'super_admin'),
        ...(ctx.matrixDoc.customRoles || []).map((r) => r.key),
      ];
      if (validRoleKeys.includes(nextRole)) {
        target.hrmRole = nextRole;
        target.role = nextRole === 'admin' ? 'admin' : 'member';
      }
    }

    await ctx.org.save();
    return res.status(200).json({
      message: `Updated ${target.name || target.email}.`,
      organization: ctx.org.toSafeJSON(ctx.user.email),
    });
  } catch (error) {
    return next(error);
  }
});

// --- LEAVE REQUESTS & APPROVAL ---
router.get('/leaves', async (req, res, next) => {
  try {
    const ctx = await resolveHrmContext(req, res);
    if (!ctx) return undefined;

    const perm = ctx.myPermissions.leaveApproval || 'Apply';
    const isAdminOrSuper =
      ctx.myHrmRole === 'super_admin' || ctx.myHrmRole === 'admin';
    const filter = { organization: ctx.org._id };

    if (isAdminOrSuper || perm === 'All' || perm === 'HR') {
      // see all
    } else if (perm === 'Team' && ctx.myDepartmentId) {
      filter.$or = [
        { departmentId: ctx.myDepartmentId },
        { applicantEmail: ctx.user.email.toLowerCase() },
      ];
    } else {
      filter.applicantEmail = ctx.user.email.toLowerCase();
    }

    const leaves = await LeaveRequest.find(filter).sort({ createdAt: -1 }).limit(80);
    return res.status(200).json({
      leaves: leaves.map((l) => ({
        id: l._id.toString(),
        applicantEmail: l.applicantEmail,
        applicantName: l.applicantName,
        departmentId: l.departmentId ? l.departmentId.toString() : null,
        departmentName: l.departmentName,
        leaveType: l.leaveType,
        startDate: l.startDate,
        endDate: l.endDate,
        reason: l.reason,
        status: l.status,
        reviewNote: l.reviewNote,
        reviewedByEmail: l.reviewedByEmail,
        reviewedAt: l.reviewedAt,
        createdAt: l.createdAt,
      })),
    });
  } catch (error) {
    return next(error);
  }
});

router.post('/leaves', async (req, res, next) => {
  try {
    const ctx = await resolveHrmContext(req, res);
    if (!ctx) return undefined;

    const startDate = typeof req.body?.startDate === 'string' ? req.body.startDate : '';
    const endDate = typeof req.body?.endDate === 'string' ? req.body.endDate : startDate;
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
    const leaveType = ['casual', 'sick', 'earned', 'other'].includes(req.body?.leaveType)
      ? req.body.leaveType
      : 'casual';

    if (!startDate || !endDate || reason.length < 3) {
      return res.status(400).json({ error: 'Select dates and enter a leave reason.' });
    }

    const dept = ctx.departments.find((d) => d._id.toString() === ctx.myDepartmentId);

    const leave = await LeaveRequest.create({
      organization: ctx.org._id,
      applicantEmail: ctx.user.email.toLowerCase(),
      applicantName: ctx.user.name || ctx.user.email.split('@')[0],
      departmentId: ctx.myDepartmentId || null,
      departmentName: dept?.name || '',
      leaveType,
      startDate,
      endDate,
      reason: reason.slice(0, 500),
      status: 'pending',
    });

    const approvers = ctx.org.members
      .filter((m) => {
        if (m.email === ctx.user.email.toLowerCase()) return false;
        if (m.role === 'owner' || m.role === 'admin' || m.hrmRole === 'hr_team') {
          return true;
        }
        return (
          ctx.myDepartmentId &&
          m.departmentId?.toString() === ctx.myDepartmentId &&
          m.hrmRole === 'dept_manager'
        );
      })
      .map((m) => m.email);

    sendPushToEmails({
      recipientEmails: approvers,
      title: `Leave Request • ${ctx.org.name}`,
      body: `${leave.applicantName} applied for ${leaveType} leave (${startDate} to ${endDate}).`,
      data: { type: 'leave_request', leaveId: leave._id.toString() },
    });

    return res.status(201).json({
      message: 'Leave application submitted.',
      leave: {
        id: leave._id.toString(),
        applicantEmail: leave.applicantEmail,
        applicantName: leave.applicantName,
        departmentName: leave.departmentName,
        leaveType: leave.leaveType,
        startDate: leave.startDate,
        endDate: leave.endDate,
        reason: leave.reason,
        status: leave.status,
        createdAt: leave.createdAt,
      },
    });
  } catch (error) {
    return next(error);
  }
});

router.patch('/leaves/:id/respond', async (req, res, next) => {
  try {
    const ctx = await resolveHrmContext(req, res);
    if (!ctx) return undefined;

    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid leave request ID.' });
    }

    const perm = ctx.myPermissions.leaveApproval || 'Apply';
    const isAdminOrSuper =
      ctx.myHrmRole === 'super_admin' || ctx.myHrmRole === 'admin';
    const canApprove =
      isAdminOrSuper ||
      perm === 'All' ||
      perm === 'HR' ||
      perm === 'Team';

    if (!canApprove) {
      return res.status(403).json({ error: 'You cannot approve leave requests.' });
    }

    const leave = await LeaveRequest.findOne({
      _id: req.params.id,
      organization: ctx.org._id,
    });
    if (!leave) return res.status(404).json({ error: 'Leave request not found.' });

    // Prevent self-approval of own leave request (bug fix!)
    if (leave.applicantEmail === ctx.user.email.toLowerCase()) {
      return res.status(403).json({
        error: 'You cannot approve or reject your own leave request.',
      });
    }

    if (
      !isAdminOrSuper &&
      perm === 'Team' &&
      leave.departmentId?.toString() !== ctx.myDepartmentId
    ) {
      return res.status(403).json({ error: 'You can only approve leaves for your own department.' });
    }

    const action = req.body?.action;
    if (action !== 'approved' && action !== 'rejected') {
      return res.status(400).json({ error: 'Action must be "approved" or "rejected".' });
    }

    leave.status = action;
    leave.reviewNote = typeof req.body?.reviewNote === 'string' ? req.body.reviewNote.trim().slice(0, 300) : '';
    leave.reviewedByEmail = ctx.user.email.toLowerCase();
    leave.reviewedAt = new Date();
    await leave.save();

    sendPushToEmails({
      recipientEmails: [leave.applicantEmail],
      title: `Leave ${action === 'approved' ? 'Approved' : 'Rejected'} • ${ctx.org.name}`,
      body: `Your ${leave.leaveType} leave (${leave.startDate} to ${leave.endDate}) was ${action}.`,
      data: { type: 'leave_status', leaveId: leave._id.toString() },
    });

    logAudit({
      organizationId: ctx.org._id,
      actorEmail: ctx.user.email,
      actorName: ctx.user.name,
      action: action === 'approved' ? 'APPROVE_LEAVE' : 'REJECT_LEAVE',
      module: 'leaves',
      target: leave.applicantEmail,
      details: `${leave.startDate} → ${leave.endDate}`,
    });

    return res.status(200).json({ message: `Leave ${action}.` });
  } catch (error) {
    return next(error);
  }
});

// --- RECRUITMENT (Openings, Hiring Requests, Candidates, Interviews) ---
router.get('/hiring', async (req, res, next) => {
  try {
    const ctx = await resolveHrmContext(req, res);
    if (!ctx) return undefined;

    const email = ctx.user.email.toLowerCase();
    const recPerm = ctx.myPermissions.recruitment || 'No';
    const hirPerm = ctx.myPermissions.hiringRequest || 'No';

    if (
      ctx.myHrmRole !== 'super_admin' &&
      recPerm === 'No' &&
      hirPerm === 'No'
    ) {
      return res.status(403).json({ error: 'You do not have access to Recruitment.' });
    }

    const filter = { organization: ctx.org._id };
    if (
      ctx.myHrmRole !== 'super_admin' &&
      !['View All', 'View', 'Full', 'Manage All'].includes(recPerm) &&
      !['View All', 'View', 'Manage All'].includes(hirPerm)
    ) {
      filter.$or = [{ createdByEmail: email }, { interviewerEmail: email }];
    }

    const items = await HiringItem.find(filter).sort({ createdAt: -1 }).limit(100);
    return res.status(200).json({
      items: items.map((item) => ({
        id: item._id.toString(),
        kind: item.kind,
        title: item.title,
        departmentId: item.departmentId ? item.departmentId.toString() : null,
        departmentName: item.departmentName,
        positionName: item.positionName,
        candidateName: item.candidateName,
        candidateEmail: item.candidateEmail,
        interviewDate: item.interviewDate,
        interviewerEmail: item.interviewerEmail,
        recommendation: item.recommendation,
        status: item.status,
        notes: item.notes,
        createdByEmail: item.createdByEmail,
        createdByName: item.createdByName,
        createdAt: item.createdAt,
      })),
    });
  } catch (error) {
    return next(error);
  }
});

router.post('/hiring', async (req, res, next) => {
  try {
    const ctx = await resolveHrmContext(req, res);
    if (!ctx) return undefined;

    const kind = ['opening', 'hiring_request', 'candidate'].includes(req.body?.kind)
      ? req.body.kind
      : 'hiring_request';
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    if (title.length < 2) {
      return res.status(400).json({ error: 'Title must be at least 2 characters.' });
    }

    const isSuper = ctx.myHrmRole === 'super_admin' || ctx.myHrmRole === 'admin';
    if (kind === 'opening' && !isSuper && ctx.myPermissions.createJobOpening !== 'Yes') {
      return res.status(403).json({ error: 'You cannot create job openings.' });
    }
    if (
      kind === 'hiring_request' &&
      !isSuper &&
      !['Manage All', 'Submit'].includes(ctx.myPermissions.hiringRequest)
    ) {
      return res.status(403).json({ error: 'You cannot submit hiring requests.' });
    }
    if (
      kind === 'candidate' &&
      !isSuper &&
      !['Full', 'Manage'].includes(ctx.myPermissions.recruitment) &&
      ctx.myPermissions.candidateSelection !== 'Manage'
    ) {
      return res.status(403).json({ error: 'You cannot add candidates.' });
    }

    const deptId = req.body?.departmentId && mongoose.Types.ObjectId.isValid(req.body.departmentId)
      ? req.body.departmentId
      : ctx.myDepartmentId;
    const dept = ctx.departments.find((d) => d._id.toString() === String(deptId));

    const item = await HiringItem.create({
      organization: ctx.org._id,
      kind,
      title: title.slice(0, 120),
      departmentId: dept ? dept._id : null,
      departmentName: dept?.name || '',
      positionName: typeof req.body?.positionName === 'string' ? req.body.positionName.trim().slice(0, 60) : '',
      candidateName: typeof req.body?.candidateName === 'string' ? req.body.candidateName.trim().slice(0, 80) : '',
      candidateEmail: typeof req.body?.candidateEmail === 'string' ? req.body.candidateEmail.trim().toLowerCase() : '',
      interviewDate: typeof req.body?.interviewDate === 'string' ? req.body.interviewDate : '',
      interviewerEmail: typeof req.body?.interviewerEmail === 'string' ? req.body.interviewerEmail.trim().toLowerCase() : '',
      status: kind === 'hiring_request' ? 'pending' : kind === 'candidate' ? 'interview' : 'open',
      notes: typeof req.body?.notes === 'string' ? req.body.notes.trim().slice(0, 800) : '',
      createdByEmail: ctx.user.email.toLowerCase(),
      createdByName: ctx.user.name || ctx.user.email.split('@')[0],
    });

    return res.status(201).json({
      message: 'Saved successfully.',
      item: {
        id: item._id.toString(),
        kind: item.kind,
        title: item.title,
        departmentName: item.departmentName,
        positionName: item.positionName,
        candidateName: item.candidateName,
        candidateEmail: item.candidateEmail,
        interviewDate: item.interviewDate,
        interviewerEmail: item.interviewerEmail,
        recommendation: item.recommendation,
        status: item.status,
        notes: item.notes,
        createdByName: item.createdByName,
        createdAt: item.createdAt,
      },
    });
  } catch (error) {
    return next(error);
  }
});

router.patch('/hiring/:id', async (req, res, next) => {
  try {
    const ctx = await resolveHrmContext(req, res);
    if (!ctx) return undefined;

    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid hiring item ID.' });
    }

    const item = await HiringItem.findOne({
      _id: req.params.id,
      organization: ctx.org._id,
    });
    if (!item) return res.status(404).json({ error: 'Item not found.' });

    const isSuper = ctx.myHrmRole === 'super_admin' || ctx.myHrmRole === 'admin';
    const canManage =
      isSuper ||
      ctx.myPermissions.hiringRequest === 'Manage All' ||
      ctx.myPermissions.recruitment === 'Full' ||
      ctx.myPermissions.candidateSelection === 'Manage' ||
      ctx.myPermissions.interviewScheduling === 'Full';
    const canRecommend = ctx.myPermissions.candidateSelection === 'Recommend';

    if (!canManage && !canRecommend) {
      return res.status(403).json({ error: 'Permission denied.' });
    }

    if (canManage) {
      const allowedStatus = ['open', 'pending', 'approved', 'interview', 'selected', 'rejected', 'closed'];
      if (allowedStatus.includes(req.body?.status)) item.status = req.body.status;
      if (typeof req.body?.interviewDate === 'string') item.interviewDate = req.body.interviewDate;
      if (typeof req.body?.interviewerEmail === 'string') {
        item.interviewerEmail = req.body.interviewerEmail.trim().toLowerCase();
      }
      if (typeof req.body?.notes === 'string') item.notes = req.body.notes.trim().slice(0, 800);
    }

    if (['', 'recommended', 'hold', 'rejected'].includes(req.body?.recommendation)) {
      item.recommendation = req.body.recommendation;
    }

    await item.save();
    return res.status(200).json({ message: 'Updated.' });
  } catch (error) {
    return next(error);
  }
});

router.delete('/hiring/:id', async (req, res, next) => {
  try {
    const ctx = await resolveHrmContext(req, res);
    if (!ctx) return undefined;

    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid hiring item ID.' });
    }

    const isSuper = ctx.myHrmRole === 'super_admin' || ctx.myHrmRole === 'admin';
    const item = await HiringItem.findOne({
      _id: req.params.id,
      organization: ctx.org._id,
    });
    if (!item) return res.status(404).json({ error: 'Item not found.' });

    const canDelete =
      isSuper ||
      ctx.myPermissions.recruitment === 'Full' ||
      ctx.myPermissions.hiringRequest === 'Manage All' ||
      item.createdByEmail === ctx.user.email.toLowerCase();

    if (!canDelete) {
      return res.status(403).json({ error: 'Permission denied.' });
    }

    await item.deleteOne();
    logAudit({
      organizationId: ctx.org._id,
      actorEmail: ctx.user.email,
      actorName: ctx.user.name,
      action: 'DELETE_HIRING_ITEM',
      module: 'recruitment',
      target: item.title,
    });
    return res.status(200).json({ message: 'Deleted.' });
  } catch (error) {
    return next(error);
  }
});

module.exports = router;
