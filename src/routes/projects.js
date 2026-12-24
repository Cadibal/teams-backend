const express = require('express');
const mongoose = require('mongoose');
const multer = require('multer');
const User = require('../models/User');
const Organization = require('../models/Organization');
const ProjectItem = require('../models/ProjectItem');
const { requireAuth } = require('../middleware/auth');
const {
  deleteFromCloudinary,
  isCloudinaryConfigured,
  uploadBufferToCloudinary,
} = require('../config/cloudinary');
const { logAudit } = require('../utils/audit');

const router = express.Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 100 * 1024 * 1024, // 100 MB
  },
});

function detectResourceType(mimeType = '', fileName = '') {
  const lowerMime = mimeType.toLowerCase();
  const ext = fileName.split('.').pop()?.toLowerCase() || '';
  if (lowerMime.startsWith('image/')) return 'image';
  if (lowerMime.startsWith('video/')) return 'video';
  if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'svg'].includes(ext)) {
    return 'image';
  }
  if (['mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v'].includes(ext)) {
    return 'video';
  }
  return 'raw';
}

function detectCategory(resourceType, mimeType = '', fileName = '') {
  if (resourceType === 'image') return 'poster';
  if (resourceType === 'video') return 'video';
  const ext = fileName.split('.').pop()?.toLowerCase() || '';
  if (['zip', 'rar', '7z', 'tar', 'gz', 'fig', 'psd', 'ai', 'apk', 'ipa'].includes(ext)) {
    return 'project';
  }
  if (
    ['pdf', 'doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx', 'csv', 'txt', 'md'].includes(ext) ||
    mimeType.includes('pdf') ||
    mimeType.includes('word') ||
    mimeType.includes('presentation') ||
    mimeType.includes('spreadsheet')
  ) {
    return 'document';
  }
  return 'other';
}

function parseJsonArray(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function resolveProjectContext(req, res) {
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
  const isOwnerOrAdmin =
    org.owner.toString() === user._id.toString() ||
    org.ownerEmail === email ||
    member?.role === 'owner' ||
    member?.role === 'admin' ||
    member?.hrmRole === 'super_admin' ||
    member?.hrmRole === 'admin';
  const myDepartmentId = member?.departmentId
    ? member.departmentId.toString()
    : null;

  return { user, org, member, email, isOwnerOrAdmin, myDepartmentId };
}

function canViewItem(item, ctx) {
  if (ctx.isOwnerOrAdmin) return true;
  if (item.createdByEmail === ctx.email) return true;

  if (item.visibility === 'org') return true;
  if (item.visibility === 'admin_only') return false;
  if (item.visibility === 'department') {
    if (!ctx.myDepartmentId) return false;
    return (item.allowedDepartmentIds || []).some(
      (id) => id.toString() === ctx.myDepartmentId
    );
  }
  if (item.visibility === 'custom') {
    return (item.allowedEmails || []).includes(ctx.email);
  }
  return false;
}

function sanitizeAccessFields(body = {}) {
  const allowedVis = ['org', 'admin_only', 'department', 'custom'];
  const visibility = allowedVis.includes(body.visibility) ? body.visibility : 'org';

  const rawDeptIds = parseJsonArray(body.allowedDepartmentIds);
  const allowedDepartmentIds = rawDeptIds.filter((id) =>
    mongoose.Types.ObjectId.isValid(id)
  );

  const rawEmails = parseJsonArray(body.allowedEmails);
  const allowedEmails = Array.from(
    new Set(
      rawEmails
        .filter((e) => typeof e === 'string' && e.includes('@'))
        .map((e) => e.trim().toLowerCase())
    )
  );

  return { visibility, allowedDepartmentIds, allowedEmails };
}

async function buildBreadcrumbs(orgId, parentId) {
  const trail = [];
  let cursor = parentId;
  let guard = 0;

  while (cursor && mongoose.Types.ObjectId.isValid(cursor) && guard < 12) {
    const folder = await ProjectItem.findOne({
      _id: cursor,
      organization: orgId,
      kind: 'folder',
    }).select('_id name parentId');
    if (!folder) break;
    trail.unshift({ id: folder._id.toString(), name: folder.name });
    cursor = folder.parentId ? folder.parentId.toString() : null;
    guard += 1;
  }

  return trail;
}

async function collectSubtree(orgId, rootId) {
  const collected = [];
  const visited = new Set();
  const queue = [rootId.toString()];

  while (queue.length > 0 && collected.length < 500) {
    const currentId = queue.shift();
    if (!currentId || visited.has(currentId)) continue;
    visited.add(currentId);

    const doc = await ProjectItem.findOne({ _id: currentId, organization: orgId });
    if (!doc) continue;
    collected.push(doc);

    if (doc.kind === 'folder') {
      const children = await ProjectItem.find({
        organization: orgId,
        parentId: doc._id,
      }).select('_id');
      for (const child of children) {
        const cid = child._id.toString();
        if (!visited.has(cid)) {
          queue.push(cid);
        }
      }
    }
  }

  return collected;
}

router.use(requireAuth);

// --- LIST ITEMS + BREADCRUMBS ---
router.get('/', async (req, res, next) => {
  try {
    const ctx = await resolveProjectContext(req, res);
    if (!ctx) return undefined;

    const view = req.query.view;

    // Admin/Owner: list EVERY folder across the entire organization with full path & count
    if (view === 'all_folders') {
      if (!ctx.isOwnerOrAdmin) {
        return res.status(403).json({
          error: 'Only Admin or Owner can view all organization folders.',
        });
      }

      const allDocs = await ProjectItem.find({
        organization: ctx.org._id,
      }).sort({ kind: -1, createdAt: -1 });

      const folderMap = new Map();
      const childCounts = new Map();

      for (const doc of allDocs) {
        const pid = doc.parentId ? doc.parentId.toString() : null;
        if (pid) {
          childCounts.set(pid, (childCounts.get(pid) || 0) + 1);
        }
        if (doc.kind === 'folder') {
          folderMap.set(doc._id.toString(), doc);
        }
      }

      const folders = allDocs
        .filter((d) => d.kind === 'folder')
        .map((f) => {
          const parts = [f.name];
          let cursor = f.parentId ? f.parentId.toString() : null;
          let guard = 0;
          while (cursor && folderMap.has(cursor) && guard < 12) {
            const p = folderMap.get(cursor);
            parts.unshift(p.name);
            cursor = p.parentId ? p.parentId.toString() : null;
            guard += 1;
          }
          return {
            ...f.toSafeJSON(),
            fullPath: parts.join(' / '),
            itemCount: childCounts.get(f._id.toString()) || 0,
          };
        });

      return res.status(200).json({
        cloudinaryConfigured: isCloudinaryConfigured(),
        parentId: null,
        breadcrumbs: [],
        items: folders,
      });
    }

    const rawParent = req.query.parentId;
    const parentId =
      rawParent && rawParent !== 'root' && mongoose.Types.ObjectId.isValid(rawParent)
        ? rawParent
        : null;

    if (parentId) {
      const parentFolder = await ProjectItem.findOne({
        _id: parentId,
        organization: ctx.org._id,
        kind: 'folder',
      });
      if (!parentFolder || !canViewItem(parentFolder, ctx)) {
        return res.status(403).json({ error: 'You do not have access to this folder.' });
      }
    }

    const items = await ProjectItem.find({
      organization: ctx.org._id,
      ...(parentId
        ? { parentId }
        : { $or: [{ parentId: null }, { parentId: { $exists: false } }] }),
    }).sort({ kind: -1, createdAt: -1 }); // folders first (folder > file alphabetically)

    const visibleItems = items.filter((item) => canViewItem(item, ctx));
    const breadcrumbs = await buildBreadcrumbs(ctx.org._id, parentId);

    return res.status(200).json({
      cloudinaryConfigured: isCloudinaryConfigured(),
      parentId,
      breadcrumbs,
      items: visibleItems.map((i) => i.toSafeJSON()),
    });
  } catch (error) {
    return next(error);
  }
});

// --- CREATE FOLDER ---
router.post('/folders', async (req, res, next) => {
  try {
    const ctx = await resolveProjectContext(req, res);
    if (!ctx) return undefined;

    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (name.length < 1 || name.length > 140) {
      return res.status(400).json({ error: 'Folder name is required.' });
    }

    const rawParentId = req.body?.parentId;
    let parentId = null;
    if (rawParentId && rawParentId !== 'root') {
      if (!mongoose.Types.ObjectId.isValid(rawParentId)) {
        return res.status(400).json({ error: 'Invalid parent folder ID.' });
      }
      const parentFolder = await ProjectItem.findOne({
        _id: rawParentId,
        organization: ctx.org._id,
        kind: 'folder',
      });
      if (!parentFolder || !canViewItem(parentFolder, ctx)) {
        return res.status(403).json({
          error: 'Parent folder not found or you do not have access.',
        });
      }
      parentId = parentFolder._id;
    }

    const access = sanitizeAccessFields(req.body);

    const folder = await ProjectItem.create({
      organization: ctx.org._id,
      kind: 'folder',
      name,
      parentId,
      ...access,
      createdBy: ctx.user._id,
      createdByEmail: ctx.email,
      createdByName: ctx.user.name || ctx.email.split('@')[0],
    });

    return res.status(201).json({
      message: `Folder "${folder.name}" created.`,
      item: folder.toSafeJSON(),
    });
  } catch (error) {
    return next(error);
  }
});

// --- UPLOAD FILE TO CLOUDINARY ---
router.post('/upload', upload.single('file'), async (req, res, next) => {
  try {
    const ctx = await resolveProjectContext(req, res);
    if (!ctx) return undefined;

    if (!isCloudinaryConfigured()) {
      return res.status(503).json({
        error:
          'Cloudinary is not configured yet. Add CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET to teams-backend/.env and restart the backend.',
      });
    }

    if (!req.file) {
      return res.status(400).json({ error: 'No file attached.' });
    }

    const rawParentId = req.body?.parentId;
    let parentId = null;
    if (rawParentId && rawParentId !== 'root') {
      if (!mongoose.Types.ObjectId.isValid(rawParentId)) {
        return res.status(400).json({ error: 'Invalid parent folder ID.' });
      }
      const parentFolder = await ProjectItem.findOne({
        _id: rawParentId,
        organization: ctx.org._id,
        kind: 'folder',
      });
      if (!parentFolder || !canViewItem(parentFolder, ctx)) {
        return res.status(403).json({
          error: 'Parent folder not found or you do not have access.',
        });
      }
      parentId = parentFolder._id;
    }

    const resourceType = detectResourceType(
      req.file.mimetype,
      req.file.originalname
    );
    const detectedCategory = detectCategory(
      resourceType,
      req.file.mimetype,
      req.file.originalname
    );
    const allowedCategories = ['poster', 'video', 'document', 'project', 'other'];
    const fileCategory = allowedCategories.includes(req.body?.fileCategory)
      ? req.body.fileCategory
      : detectedCategory;

    const displayName =
      typeof req.body?.displayName === 'string' && req.body.displayName.trim()
        ? req.body.displayName.trim().slice(0, 140)
        : req.file.originalname.slice(0, 140);

    const compress =
      req.body?.compress === 'true' || req.body?.compress === true;

    const uploadOptions = {
      folder: `cadibal-teams/${ctx.org._id.toString()}`,
      resource_type: resourceType,
      use_filename: true,
      unique_filename: true,
    };

    if (compress && resourceType === 'image') {
      uploadOptions.transformation = [
        { quality: 'auto:good', fetch_format: 'auto' },
      ];
    } else if (compress && resourceType === 'video') {
      uploadOptions.transformation = [
        { quality: 'auto:eco', video_codec: 'auto' },
      ];
    }

    const result = await uploadBufferToCloudinary(req.file.buffer, uploadOptions);
    const access = sanitizeAccessFields(req.body);

    const saved = await ProjectItem.create({
      organization: ctx.org._id,
      kind: 'file',
      name: displayName,
      parentId,
      fileCategory,
      mimeType: req.file.mimetype || '',
      originalSize: req.file.size || 0,
      storedSize: result.bytes || req.file.size || 0,
      compressed: compress && (resourceType === 'image' || resourceType === 'video'),
      url: result.secure_url,
      cloudinaryPublicId: result.public_id,
      cloudinaryResourceType: resourceType,
      ...access,
      createdBy: ctx.user._id,
      createdByEmail: ctx.email,
      createdByName: ctx.user.name || ctx.email.split('@')[0],
    });

    return res.status(201).json({
      message: `"${saved.name}" uploaded successfully.`,
      item: saved.toSafeJSON(),
    });
  } catch (error) {
    return next(error);
  }
});

// --- RENAME / UPDATE ACCESS / MOVE ---
router.patch('/:id', async (req, res, next) => {
  try {
    const ctx = await resolveProjectContext(req, res);
    if (!ctx) return undefined;

    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid item ID.' });
    }

    const item = await ProjectItem.findOne({
      _id: req.params.id,
      organization: ctx.org._id,
    });
    if (!item) return res.status(404).json({ error: 'Item not found.' });

    if (!ctx.isOwnerOrAdmin && item.createdByEmail !== ctx.email) {
      return res.status(403).json({
        error: 'Only the owner, admin, or uploader can edit this item.',
      });
    }

    if (typeof req.body?.name === 'string' && req.body.name.trim()) {
      item.name = req.body.name.trim().slice(0, 140);
    }

    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'visibility')) {
      const access = sanitizeAccessFields(req.body);
      item.visibility = access.visibility;
      item.allowedDepartmentIds = access.allowedDepartmentIds;
      item.allowedEmails = access.allowedEmails;
    }

    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'parentId')) {
      const nextParent = req.body.parentId;
      if (!nextParent || nextParent === 'root') {
        item.parentId = null;
      } else if (
        mongoose.Types.ObjectId.isValid(nextParent) &&
        nextParent !== item._id.toString()
      ) {
        const targetParent = await ProjectItem.findOne({
          _id: nextParent,
          organization: ctx.org._id,
          kind: 'folder',
        });
        if (!targetParent || !canViewItem(targetParent, ctx)) {
          return res.status(403).json({
            error: 'Target folder not found or you do not have access.',
          });
        }
        // Prevent moving a folder into one of its own descendants (cycle protection!)
        if (item.kind === 'folder') {
          const descendants = await collectSubtree(ctx.org._id, item._id);
          const descIds = new Set(descendants.map((d) => d._id.toString()));
          if (descIds.has(targetParent._id.toString())) {
            return res.status(400).json({
              error: 'Cannot move a folder inside itself or its subfolder.',
            });
          }
        }
        item.parentId = targetParent._id;
      }
    }

    await item.save();
    return res.status(200).json({
      message: 'Updated successfully.',
      item: item.toSafeJSON(),
    });
  } catch (error) {
    return next(error);
  }
});

// --- DELETE FILE OR FOLDER (RECURSIVE + CLOUDINARY CLEANUP) ---
router.delete('/:id', async (req, res, next) => {
  try {
    const ctx = await resolveProjectContext(req, res);
    if (!ctx) return undefined;

    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid item ID.' });
    }

    const root = await ProjectItem.findOne({
      _id: req.params.id,
      organization: ctx.org._id,
    });
    if (!root) return res.status(404).json({ error: 'Item not found.' });

    if (!ctx.isOwnerOrAdmin && root.createdByEmail !== ctx.email) {
      return res.status(403).json({
        error: 'Only the owner, admin, or uploader can delete this item.',
      });
    }

    const subtree = await collectSubtree(ctx.org._id, root._id);

    for (const doc of subtree) {
      if (doc.kind === 'file' && doc.cloudinaryPublicId) {
        try {
          await deleteFromCloudinary(
            doc.cloudinaryPublicId,
            doc.cloudinaryResourceType
          );
        } catch (err) {
          console.error('Cloudinary delete warning:', err.message);
        }
      }
    }

    await ProjectItem.deleteMany({
      _id: { $in: subtree.map((d) => d._id) },
    });

    logAudit({
      organizationId: ctx.org._id,
      actorEmail: ctx.email,
      actorName: ctx.user.name,
      action: root.kind === 'folder' ? 'DELETE_FOLDER' : 'DELETE_FILE',
      module: 'projects',
      target: root.name,
      details: `${subtree.length} item(s) removed`,
    });

    return res.status(200).json({
      message:
        root.kind === 'folder'
          ? `Deleted folder "${root.name}" (${subtree.length - 1} inner items).`
          : `Deleted "${root.name}".`,
    });
  } catch (error) {
    return next(error);
  }
});

module.exports = router;
