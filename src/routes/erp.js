const crypto = require('crypto');
const express = require('express');
const mongoose = require('mongoose');
const multer = require('multer');
const User = require('../models/User');
const Organization = require('../models/Organization');
const PermissionMatrix = require('../models/PermissionMatrix');
const {
  FinanceEntry,
  InventoryItem,
  OrderRecord,
  ErpProject,
  Vendor,
  ErpDocument,
} = require('../models/erpModels');
const { requireAuth } = require('../middleware/auth');
const { logAudit } = require('../utils/audit');
const {
  deleteFromCloudinary,
  isCloudinaryConfigured,
  uploadBufferToCloudinary,
} = require('../config/cloudinary');

const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 },
});

function todayISO() {
  const n = new Date();
  return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`;
}

function makeOrderNumber(kind) {
  const prefix = kind === 'quotation' ? 'QT' : kind === 'sales_order' ? 'SO' : 'PO';
  return `${prefix}-${new Date().getFullYear()}-${crypto.randomInt(1000, 9999)}`;
}

async function resolveErpContext(req, res) {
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
  const myHrmRole =
    org.owner.toString() === user._id.toString() || org.ownerEmail === email || member?.role === 'owner'
      ? 'super_admin'
      : member?.hrmRole || (member?.role === 'admin' ? 'admin' : 'employee');

  const isOwnerOrAdmin = myHrmRole === 'super_admin' || myHrmRole === 'admin';
  const matrixDoc = await PermissionMatrix.findOne({ organization: org._id });
  const matrix = matrixDoc?.matrix || PermissionMatrix.DEFAULT_MATRIX;
  const erpAccess = isOwnerOrAdmin
    ? 'Full'
    : matrix[myHrmRole]?.erpAccess ||
      PermissionMatrix.DEFAULT_MATRIX[myHrmRole]?.erpAccess ||
      'No';

  if (!isOwnerOrAdmin && erpAccess === 'No') {
    res.status(403).json({ error: 'You do not have access to the ERP module.' });
    return null;
  }

  const canWrite = isOwnerOrAdmin || erpAccess === 'Full';
  return { user, org, email, myHrmRole, isOwnerOrAdmin, erpAccess, canWrite };
}

function requireWrite(ctx, res) {
  if (!ctx.canWrite) {
    res.status(403).json({ error: 'Read-only ERP access. Contact Admin for write permission.' });
    return false;
  }
  return true;
}

function serialize(doc) {
  const obj = doc.toObject ? doc.toObject() : doc;
  return { ...obj, id: obj._id.toString(), _id: undefined, __v: undefined };
}

router.use(requireAuth);

// --- ERP OVERVIEW ---
router.get('/overview', async (req, res, next) => {
  try {
    const ctx = await resolveErpContext(req, res);
    if (!ctx) return undefined;

    const orgId = ctx.org._id;
    const [finance, inventory, orders, projects, vendors, documents] = await Promise.all([
      FinanceEntry.find({ organization: orgId }).sort({ date: -1, createdAt: -1 }),
      InventoryItem.find({ organization: orgId }).sort({ createdAt: -1 }),
      OrderRecord.find({ organization: orgId }).sort({ date: -1, createdAt: -1 }),
      ErpProject.find({ organization: orgId }).sort({ createdAt: -1 }),
      Vendor.find({ organization: orgId }).sort({ createdAt: -1 }),
      ErpDocument.find({ organization: orgId }).sort({ date: -1, createdAt: -1 }),
    ]);

    const totalIncome = finance
      .filter((f) => f.type === 'income')
      .reduce((s, f) => s + (f.amount || 0), 0);
    const totalExpense = finance
      .filter((f) => f.type === 'expense')
      .reduce((s, f) => s + (f.amount || 0), 0);
    const lowStockCount = inventory.filter((i) => i.quantity <= i.minStock).length;
    const inventoryValue = inventory.reduce(
      (s, i) => s + (i.quantity || 0) * (i.unitPrice || 0),
      0
    );
    const salesTotal = orders
      .filter((o) => o.kind === 'sales_order' && o.status !== 'cancelled')
      .reduce((s, o) => s + (o.amount || 0), 0);
    const purchaseTotal = orders
      .filter((o) => o.kind === 'purchase_order' && o.status !== 'cancelled')
      .reduce((s, o) => s + (o.amount || 0), 0);
    const activeProjects = projects.filter((p) => p.status === 'active').length;
    const pendingVendorPayments = vendors.filter((v) => v.paymentStatus !== 'paid').length;

    return res.status(200).json({
      canWrite: ctx.canWrite,
      cloudinaryConfigured: isCloudinaryConfigured(),
      summary: {
        totalIncome,
        totalExpense,
        netProfit: totalIncome - totalExpense,
        lowStockCount,
        inventoryCount: inventory.length,
        inventoryValue,
        salesTotal,
        purchaseTotal,
        ordersCount: orders.length,
        activeProjects,
        projectsCount: projects.length,
        vendorsCount: vendors.length,
        pendingVendorPayments,
        documentsCount: documents.length,
      },
      finance: finance.map(serialize),
      inventory: inventory.map(serialize),
      orders: orders.map(serialize),
      projects: projects.map(serialize),
      vendors: vendors.map(serialize),
      documents: documents.map(serialize),
    });
  } catch (error) {
    return next(error);
  }
});

// --- FINANCE & ACCOUNTING ---
router.post('/finance', async (req, res, next) => {
  try {
    const ctx = await resolveErpContext(req, res);
    if (!ctx || !requireWrite(ctx, res)) return undefined;

    const type = req.body?.type === 'expense' ? 'expense' : 'income';
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    const amount = Number(req.body?.amount);
    if (!title || !Number.isFinite(amount) || amount < 0) {
      return res.status(400).json({ error: 'Valid title and amount are required.' });
    }

    const entry = await FinanceEntry.create({
      organization: ctx.org._id,
      type,
      category: typeof req.body?.category === 'string' && req.body.category.trim() ? req.body.category.trim() : 'General',
      title,
      amount,
      date: req.body?.date || todayISO(),
      paymentMethod: req.body?.paymentMethod || 'Bank Transfer',
      referenceNo: req.body?.referenceNo || '',
      notes: req.body?.notes || '',
      createdByEmail: ctx.email,
      createdByName: ctx.user.name || ctx.email.split('@')[0],
    });
    logAudit({ organizationId: ctx.org._id, actorEmail: ctx.email, actorName: ctx.user.name, action: `ERP_${type.toUpperCase()}`, module: 'erp_finance', target: title, details: `₹${amount}` });
    return res.status(201).json({ message: 'Entry saved.', item: serialize(entry) });
  } catch (error) {
    return next(error);
  }
});

router.delete('/finance/:id', async (req, res, next) => {
  try {
    const ctx = await resolveErpContext(req, res);
    if (!ctx || !requireWrite(ctx, res)) return undefined;
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ error: 'Invalid ID.' });
    await FinanceEntry.findOneAndDelete({ _id: req.params.id, organization: ctx.org._id });
    return res.status(200).json({ message: 'Entry deleted.' });
  } catch (error) {
    return next(error);
  }
});

router.get('/finance/export', async (req, res, next) => {
  try {
    const ctx = await resolveErpContext(req, res);
    if (!ctx) return undefined;
    const entries = await FinanceEntry.find({ organization: ctx.org._id }).sort({ date: -1 });
    const esc = (v) => {
      const s = String(v ?? '');
      const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
      return `"${safe.replace(/"/g, '""')}"`;
    };
    const rows = [
      'Date,Type,Category,Title,Amount,Payment Method,Reference,Notes',
      ...entries.map((e) =>
        [esc(e.date), esc(e.type), esc(e.category), esc(e.title), e.amount, esc(e.paymentMethod), esc(e.referenceNo), esc(e.notes)].join(',')
      ),
    ];
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="finance-report-${todayISO()}.csv"`);
    return res.status(200).send(rows.join('\n'));
  } catch (error) {
    return next(error);
  }
});

// --- INVENTORY MANAGEMENT ---
router.post('/inventory', async (req, res, next) => {
  try {
    const ctx = await resolveErpContext(req, res);
    if (!ctx || !requireWrite(ctx, res)) return undefined;
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!name) return res.status(400).json({ error: 'Product name is required.' });
    const item = await InventoryItem.create({
      organization: ctx.org._id,
      name,
      sku: req.body?.sku || `SKU-${crypto.randomInt(1000, 9999)}`,
      category: req.body?.category || 'General',
      quantity: Math.max(0, Number(req.body?.quantity) || 0),
      minStock: Math.max(0, Number(req.body?.minStock) || 5),
      unitPrice: Math.max(0, Number(req.body?.unitPrice) || 0),
      unit: req.body?.unit || 'pcs',
      supplierName: req.body?.supplierName || '',
      createdByEmail: ctx.email,
    });
    return res.status(201).json({ message: 'Product added.', item: serialize(item) });
  } catch (error) {
    return next(error);
  }
});

router.patch('/inventory/:id', async (req, res, next) => {
  try {
    const ctx = await resolveErpContext(req, res);
    if (!ctx || !requireWrite(ctx, res)) return undefined;
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ error: 'Invalid ID.' });
    const item = await InventoryItem.findOne({ _id: req.params.id, organization: ctx.org._id });
    if (!item) return res.status(404).json({ error: 'Product not found.' });
    if (typeof req.body?.quantity !== 'undefined') item.quantity = Math.max(0, Number(req.body.quantity) || 0);
    if (typeof req.body?.unitPrice !== 'undefined') item.unitPrice = Math.max(0, Number(req.body.unitPrice) || 0);
    if (typeof req.body?.minStock !== 'undefined') item.minStock = Math.max(0, Number(req.body.minStock) || 0);
    await item.save();
    return res.status(200).json({ message: 'Stock updated.', item: serialize(item) });
  } catch (error) {
    return next(error);
  }
});

router.delete('/inventory/:id', async (req, res, next) => {
  try {
    const ctx = await resolveErpContext(req, res);
    if (!ctx || !requireWrite(ctx, res)) return undefined;
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ error: 'Invalid ID.' });
    await InventoryItem.findOneAndDelete({ _id: req.params.id, organization: ctx.org._id });
    return res.status(200).json({ message: 'Product deleted.' });
  } catch (error) {
    return next(error);
  }
});

// --- SALES & PURCHASE ---
router.post('/orders', async (req, res, next) => {
  try {
    const ctx = await resolveErpContext(req, res);
    if (!ctx || !requireWrite(ctx, res)) return undefined;
    const kind = ['quotation', 'sales_order', 'purchase_order'].includes(req.body?.kind) ? req.body.kind : 'sales_order';
    const partyName = typeof req.body?.partyName === 'string' ? req.body.partyName.trim() : '';
    const amount = Number(req.body?.amount);
    if (!partyName || !Number.isFinite(amount) || amount < 0) {
      return res.status(400).json({ error: 'Customer/Supplier name and amount are required.' });
    }
    const order = await OrderRecord.create({
      organization: ctx.org._id,
      kind,
      orderNumber: req.body?.orderNumber || makeOrderNumber(kind),
      partyName,
      itemSummary: req.body?.itemSummary || '',
      amount,
      date: req.body?.date || todayISO(),
      status: 'draft',
      notes: req.body?.notes || '',
      createdByEmail: ctx.email,
    });
    return res.status(201).json({ message: `${order.orderNumber} created.`, item: serialize(order) });
  } catch (error) {
    return next(error);
  }
});

router.patch('/orders/:id', async (req, res, next) => {
  try {
    const ctx = await resolveErpContext(req, res);
    if (!ctx || !requireWrite(ctx, res)) return undefined;
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ error: 'Invalid ID.' });
    const order = await OrderRecord.findOne({ _id: req.params.id, organization: ctx.org._id });
    if (!order) return res.status(404).json({ error: 'Order not found.' });
    if (['draft', 'sent', 'approved', 'fulfilled', 'paid', 'cancelled'].includes(req.body?.status)) {
      order.status = req.body.status;
    }
    await order.save();
    return res.status(200).json({ message: 'Order updated.', item: serialize(order) });
  } catch (error) {
    return next(error);
  }
});

router.delete('/orders/:id', async (req, res, next) => {
  try {
    const ctx = await resolveErpContext(req, res);
    if (!ctx || !requireWrite(ctx, res)) return undefined;
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ error: 'Invalid ID.' });
    await OrderRecord.findOneAndDelete({ _id: req.params.id, organization: ctx.org._id });
    return res.status(200).json({ message: 'Order deleted.' });
  } catch (error) {
    return next(error);
  }
});

// --- ERP PROJECT MANAGEMENT ---
router.post('/projects', async (req, res, next) => {
  try {
    const ctx = await resolveErpContext(req, res);
    if (!ctx || !requireWrite(ctx, res)) return undefined;
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!name) return res.status(400).json({ error: 'Project name is required.' });
    const project = await ErpProject.create({
      organization: ctx.org._id,
      name,
      clientName: req.body?.clientName || '',
      departmentName: req.body?.departmentName || '',
      budget: Math.max(0, Number(req.body?.budget) || 0),
      spent: Math.max(0, Number(req.body?.spent) || 0),
      progress: Math.min(100, Math.max(0, Number(req.body?.progress) || 0)),
      deadline: req.body?.deadline || '',
      status: ['planning', 'active', 'on_hold', 'completed'].includes(req.body?.status) ? req.body.status : 'active',
      notes: req.body?.notes || '',
      createdByEmail: ctx.email,
    });
    return res.status(201).json({ message: 'Project created.', item: serialize(project) });
  } catch (error) {
    return next(error);
  }
});

router.patch('/projects/:id', async (req, res, next) => {
  try {
    const ctx = await resolveErpContext(req, res);
    if (!ctx || !requireWrite(ctx, res)) return undefined;
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ error: 'Invalid ID.' });
    const project = await ErpProject.findOne({ _id: req.params.id, organization: ctx.org._id });
    if (!project) return res.status(404).json({ error: 'Project not found.' });
    if (typeof req.body?.progress !== 'undefined') {
      project.progress = Math.min(100, Math.max(0, Number(req.body.progress) || 0));
    }
    if (typeof req.body?.spent !== 'undefined') {
      project.spent = Math.max(0, Number(req.body.spent) || 0);
    }
    if (['planning', 'active', 'on_hold', 'completed'].includes(req.body?.status)) {
      project.status = req.body.status;
    }
    await project.save();
    return res.status(200).json({ message: 'Project updated.', item: serialize(project) });
  } catch (error) {
    return next(error);
  }
});

router.delete('/projects/:id', async (req, res, next) => {
  try {
    const ctx = await resolveErpContext(req, res);
    if (!ctx || !requireWrite(ctx, res)) return undefined;
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ error: 'Invalid ID.' });
    await ErpProject.findOneAndDelete({ _id: req.params.id, organization: ctx.org._id });
    return res.status(200).json({ message: 'Project deleted.' });
  } catch (error) {
    return next(error);
  }
});

// --- VENDOR MANAGEMENT ---
router.post('/vendors', async (req, res, next) => {
  try {
    const ctx = await resolveErpContext(req, res);
    if (!ctx || !requireWrite(ctx, res)) return undefined;
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!name) return res.status(400).json({ error: 'Vendor name is required.' });
    const vendor = await Vendor.create({
      organization: ctx.org._id,
      name,
      company: req.body?.company || '',
      email: req.body?.email || '',
      phone: req.body?.phone || '',
      category: req.body?.category || 'Supplier',
      contractStart: req.body?.contractStart || '',
      contractEnd: req.body?.contractEnd || '',
      contractValue: Math.max(0, Number(req.body?.contractValue) || 0),
      paymentStatus: ['pending', 'partial', 'paid'].includes(req.body?.paymentStatus) ? req.body.paymentStatus : 'pending',
      notes: req.body?.notes || '',
      createdByEmail: ctx.email,
    });
    return res.status(201).json({ message: 'Vendor added.', item: serialize(vendor) });
  } catch (error) {
    return next(error);
  }
});

router.patch('/vendors/:id', async (req, res, next) => {
  try {
    const ctx = await resolveErpContext(req, res);
    if (!ctx || !requireWrite(ctx, res)) return undefined;
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ error: 'Invalid ID.' });
    const vendor = await Vendor.findOne({ _id: req.params.id, organization: ctx.org._id });
    if (!vendor) return res.status(404).json({ error: 'Vendor not found.' });
    if (['pending', 'partial', 'paid'].includes(req.body?.paymentStatus)) {
      vendor.paymentStatus = req.body.paymentStatus;
    }
    await vendor.save();
    return res.status(200).json({ message: 'Vendor updated.', item: serialize(vendor) });
  } catch (error) {
    return next(error);
  }
});

router.delete('/vendors/:id', async (req, res, next) => {
  try {
    const ctx = await resolveErpContext(req, res);
    if (!ctx || !requireWrite(ctx, res)) return undefined;
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ error: 'Invalid ID.' });
    await Vendor.findOneAndDelete({ _id: req.params.id, organization: ctx.org._id });
    return res.status(200).json({ message: 'Vendor deleted.' });
  } catch (error) {
    return next(error);
  }
});

// --- ERP DOCUMENT MANAGEMENT ---
router.post('/documents', upload.single('file'), async (req, res, next) => {
  try {
    const ctx = await resolveErpContext(req, res);
    if (!ctx || !requireWrite(ctx, res)) return undefined;

    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    if (!title) return res.status(400).json({ error: 'Document title is required.' });

    const rawFileUrl =
      typeof req.body?.fileUrl === 'string' ? req.body.fileUrl.trim() : '';
    let fileUrl = '';
    if (rawFileUrl) {
      if (!/^https?:\/\//i.test(rawFileUrl)) {
        return res.status(400).json({
          error: 'Document link must start with https:// or http://',
        });
      }
      fileUrl = rawFileUrl;
    }
    let cloudinaryPublicId = '';
    let cloudinaryResourceType = '';

    if (req.file && isCloudinaryConfigured()) {
      const resourceType = req.file.mimetype.startsWith('image/')
        ? 'image'
        : req.file.mimetype.startsWith('video/')
          ? 'video'
          : 'raw';
      const uploaded = await uploadBufferToCloudinary(req.file.buffer, {
        folder: `cadibal-erp/${ctx.org._id.toString()}`,
        resource_type: resourceType,
        use_filename: true,
        unique_filename: true,
      });
      fileUrl = uploaded.secure_url;
      cloudinaryPublicId = uploaded.public_id;
      cloudinaryResourceType = resourceType;
    }

    const doc = await ErpDocument.create({
      organization: ctx.org._id,
      title,
      category: ['contract', 'invoice', 'employee_doc', 'policy', 'other'].includes(req.body?.category)
        ? req.body.category
        : 'contract',
      referenceNo: req.body?.referenceNo || '',
      partyName: req.body?.partyName || '',
      date: req.body?.date || todayISO(),
      fileUrl,
      cloudinaryPublicId,
      cloudinaryResourceType,
      notes: req.body?.notes || '',
      createdByEmail: ctx.email,
      createdByName: ctx.user.name || ctx.email.split('@')[0],
    });
    return res.status(201).json({ message: 'Document saved.', item: serialize(doc) });
  } catch (error) {
    return next(error);
  }
});

router.delete('/documents/:id', async (req, res, next) => {
  try {
    const ctx = await resolveErpContext(req, res);
    if (!ctx || !requireWrite(ctx, res)) return undefined;
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ error: 'Invalid ID.' });
    const doc = await ErpDocument.findOneAndDelete({ _id: req.params.id, organization: ctx.org._id });
    if (!doc) return res.status(404).json({ error: 'Document not found.' });
    if (doc.cloudinaryPublicId) {
      try {
        await deleteFromCloudinary(doc.cloudinaryPublicId, doc.cloudinaryResourceType);
      } catch (err) {
        console.error('ERP Cloudinary delete warning:', err.message);
      }
    }
    return res.status(200).json({ message: 'Document deleted.' });
  } catch (error) {
    return next(error);
  }
});

module.exports = router;
