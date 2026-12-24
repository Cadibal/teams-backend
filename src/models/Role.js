const mongoose = require('mongoose');

const ALL_SIDEBAR_KEYS = [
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
  'notifications',
  'team',
  'roles',
  'audit',
  'settings',
];

const roleSchema = new mongoose.Schema(
  {
    organization: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      index: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 50,
    },
    parentRole: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Role',
      default: null,
    },
    canAssignTasks: {
      type: Boolean,
      default: false,
    },
    sidebarPermissions: {
      type: [String],
      default: ['dashboard', 'chat', 'schedule', 'tasks', 'reports', 'attendance', 'settings'],
    },
    color: {
      type: String,
      default: 'slate',
      enum: ['orange', 'indigo', 'emerald', 'sky', 'rose', 'amber', 'slate'],
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

roleSchema.index({ organization: 1, name: 1 }, { unique: true });

roleSchema.statics.ALL_SIDEBAR_KEYS = ALL_SIDEBAR_KEYS;

module.exports = mongoose.model('Role', roleSchema);
