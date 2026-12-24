const mongoose = require('mongoose');

const hiringItemSchema = new mongoose.Schema(
  {
    organization: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      index: true,
    },
    kind: {
      type: String,
      enum: ['opening', 'hiring_request', 'candidate'],
      required: true,
      index: true,
    },
    title: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
    departmentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Department',
      default: null,
    },
    departmentName: {
      type: String,
      default: '',
    },
    positionName: {
      type: String,
      default: '',
      trim: true,
    },
    candidateName: {
      type: String,
      default: '',
      trim: true,
    },
    candidateEmail: {
      type: String,
      default: '',
      lowercase: true,
      trim: true,
    },
    interviewDate: {
      type: String,
      default: '',
    },
    interviewerEmail: {
      type: String,
      default: '',
      lowercase: true,
      trim: true,
    },
    recommendation: {
      type: String,
      enum: ['', 'recommended', 'hold', 'rejected'],
      default: '',
    },
    status: {
      type: String,
      enum: ['open', 'pending', 'approved', 'interview', 'selected', 'rejected', 'closed'],
      default: 'open',
      index: true,
    },
    notes: {
      type: String,
      default: '',
      trim: true,
      maxlength: 800,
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

module.exports = mongoose.model('HiringItem', hiringItemSchema);
