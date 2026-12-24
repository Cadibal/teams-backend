const mongoose = require('mongoose');

const projectItemSchema = new mongoose.Schema(
  {
    organization: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      index: true,
    },
    kind: {
      type: String,
      enum: ['folder', 'file'],
      required: true,
      index: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 140,
    },
    parentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'ProjectItem',
      default: null,
      index: true,
    },
    // File-only metadata
    fileCategory: {
      type: String,
      enum: ['poster', 'video', 'document', 'project', 'other', ''],
      default: '',
    },
    mimeType: {
      type: String,
      default: '',
    },
    originalSize: {
      type: Number,
      default: 0,
    },
    storedSize: {
      type: Number,
      default: 0,
    },
    compressed: {
      type: Boolean,
      default: false,
    },
    url: {
      type: String,
      default: '',
    },
    cloudinaryPublicId: {
      type: String,
      default: '',
    },
    cloudinaryResourceType: {
      type: String,
      enum: ['image', 'video', 'raw', ''],
      default: '',
    },
    // HRM / Admin Visibility Control
    visibility: {
      type: String,
      enum: ['org', 'admin_only', 'department', 'custom'],
      default: 'org',
      index: true,
    },
    allowedDepartmentIds: {
      type: [mongoose.Schema.Types.ObjectId],
      ref: 'Department',
      default: [],
    },
    allowedEmails: {
      type: [String],
      default: [],
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    createdByEmail: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
    },
    createdByName: {
      type: String,
      default: '',
    },
  },
  { timestamps: true }
);

projectItemSchema.methods.toSafeJSON = function toSafeJSON() {
  return {
    id: this._id.toString(),
    kind: this.kind,
    name: this.name,
    parentId: this.parentId ? this.parentId.toString() : null,
    fileCategory: this.fileCategory || '',
    mimeType: this.mimeType || '',
    originalSize: this.originalSize || 0,
    storedSize: this.storedSize || 0,
    compressed: Boolean(this.compressed),
    url: this.url || '',
    cloudinaryResourceType: this.cloudinaryResourceType || '',
    visibility: this.visibility || 'org',
    allowedDepartmentIds: (this.allowedDepartmentIds || []).map((id) =>
      id.toString()
    ),
    allowedEmails: this.allowedEmails || [],
    createdByEmail: this.createdByEmail,
    createdByName: this.createdByName,
    createdAt: this.createdAt,
    updatedAt: this.updatedAt,
  };
};

module.exports = mongoose.model('ProjectItem', projectItemSchema);
