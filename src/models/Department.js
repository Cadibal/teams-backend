const mongoose = require('mongoose');

const departmentSchema = new mongoose.Schema(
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
      maxlength: 60,
    },
    description: {
      type: String,
      default: '',
      trim: true,
      maxlength: 240,
    },
    color: {
      type: String,
      default: 'orange',
      enum: ['orange', 'indigo', 'emerald', 'sky', 'rose', 'amber', 'slate'],
    },
    headEmail: {
      type: String,
      default: '',
      lowercase: true,
      trim: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
  },
  { timestamps: true }
);

departmentSchema.index({ organization: 1, name: 1 }, { unique: true });

module.exports = mongoose.model('Department', departmentSchema);
