const mongoose = require('mongoose');

const financeEntrySchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    type: { type: String, enum: ['income', 'expense'], required: true, index: true },
    category: { type: String, default: 'General', trim: true, maxlength: 60 },
    title: { type: String, required: true, trim: true, maxlength: 140 },
    amount: { type: Number, required: true, min: 0 },
    date: { type: String, required: true, index: true },
    paymentMethod: { type: String, default: 'Bank Transfer', trim: true },
    referenceNo: { type: String, default: '', trim: true },
    notes: { type: String, default: '', trim: true, maxlength: 500 },
    createdByEmail: { type: String, required: true, lowercase: true },
    createdByName: { type: String, default: '' },
  },
  { timestamps: true }
);

const inventoryItemSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    sku: { type: String, default: '', trim: true, uppercase: true },
    category: { type: String, default: 'General', trim: true },
    quantity: { type: Number, default: 0, min: 0 },
    minStock: { type: Number, default: 5, min: 0 },
    unitPrice: { type: Number, default: 0, min: 0 },
    unit: { type: String, default: 'pcs', trim: true },
    supplierName: { type: String, default: '', trim: true },
    createdByEmail: { type: String, required: true, lowercase: true },
  },
  { timestamps: true }
);

const orderRecordSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    kind: { type: String, enum: ['quotation', 'sales_order', 'purchase_order'], required: true, index: true },
    orderNumber: { type: String, required: true, trim: true },
    partyName: { type: String, required: true, trim: true, maxlength: 120 },
    itemSummary: { type: String, default: '', trim: true, maxlength: 300 },
    amount: { type: Number, required: true, min: 0 },
    date: { type: String, required: true },
    status: {
      type: String,
      enum: ['draft', 'sent', 'approved', 'fulfilled', 'paid', 'cancelled'],
      default: 'draft',
    },
    notes: { type: String, default: '', trim: true, maxlength: 500 },
    createdByEmail: { type: String, required: true, lowercase: true },
  },
  { timestamps: true }
);

const erpProjectSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    clientName: { type: String, default: '', trim: true },
    departmentName: { type: String, default: '', trim: true },
    budget: { type: Number, default: 0, min: 0 },
    spent: { type: Number, default: 0, min: 0 },
    progress: { type: Number, default: 0, min: 0, max: 100 },
    deadline: { type: String, default: '' },
    status: {
      type: String,
      enum: ['planning', 'active', 'on_hold', 'completed'],
      default: 'planning',
    },
    notes: { type: String, default: '', trim: true, maxlength: 600 },
    createdByEmail: { type: String, required: true, lowercase: true },
  },
  { timestamps: true }
);

const vendorSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    company: { type: String, default: '', trim: true },
    email: { type: String, default: '', lowercase: true, trim: true },
    phone: { type: String, default: '', trim: true },
    category: { type: String, default: 'Supplier', trim: true },
    contractStart: { type: String, default: '' },
    contractEnd: { type: String, default: '' },
    contractValue: { type: Number, default: 0, min: 0 },
    paymentStatus: { type: String, enum: ['pending', 'partial', 'paid'], default: 'pending' },
    notes: { type: String, default: '', trim: true, maxlength: 500 },
    createdByEmail: { type: String, required: true, lowercase: true },
  },
  { timestamps: true }
);

const erpDocumentSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    title: { type: String, required: true, trim: true, maxlength: 140 },
    category: {
      type: String,
      enum: ['contract', 'invoice', 'employee_doc', 'policy', 'other'],
      default: 'contract',
      index: true,
    },
    referenceNo: { type: String, default: '', trim: true },
    partyName: { type: String, default: '', trim: true },
    date: { type: String, required: true },
    fileUrl: { type: String, default: '' },
    cloudinaryPublicId: { type: String, default: '' },
    cloudinaryResourceType: { type: String, default: '' },
    notes: { type: String, default: '', trim: true, maxlength: 500 },
    createdByEmail: { type: String, required: true, lowercase: true },
    createdByName: { type: String, default: '' },
  },
  { timestamps: true }
);

module.exports = {
  FinanceEntry: mongoose.model('FinanceEntry', financeEntrySchema),
  InventoryItem: mongoose.model('InventoryItem', inventoryItemSchema),
  OrderRecord: mongoose.model('OrderRecord', orderRecordSchema),
  ErpProject: mongoose.model('ErpProject', erpProjectSchema),
  Vendor: mongoose.model('Vendor', vendorSchema),
  ErpDocument: mongoose.model('ErpDocument', erpDocumentSchema),
};
