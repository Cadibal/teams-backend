const mongoose = require('mongoose');

const dailyReportSchema = new mongoose.Schema(
  {
    organization: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      index: true,
    },
    author: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    authorEmail: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
      index: true,
    },
    authorName: {
      type: String,
      default: '',
    },
    authorRoleLabel: {
      type: String,
      default: 'Member',
    },
    recipientType: {
      type: String,
      enum: ['head', 'admin'],
      required: true,
    },
    recipientEmail: {
      type: String,
      default: '',
      lowercase: true,
      trim: true,
      index: true,
    },
    reportDate: {
      type: String, // YYYY-MM-DD
      required: true,
      index: true,
    },
    summary: {
      type: String,
      required: true,
      trim: true,
      maxlength: 2000,
    },
    nextPlan: {
      type: String,
      default: '',
      trim: true,
      maxlength: 1000,
    },
    blockers: {
      type: String,
      default: '',
      trim: true,
      maxlength: 1000,
    },
    status: {
      type: String,
      enum: ['submitted', 'reviewed'],
      default: 'submitted',
    },
    feedback: {
      type: String,
      default: '',
      trim: true,
      maxlength: 500,
    },
    reviewedByEmail: {
      type: String,
      default: '',
    },
    reviewedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

module.exports = mongoose.model('DailyReport', dailyReportSchema);
