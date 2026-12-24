const mongoose = require('mongoose');

const performanceSchema = new mongoose.Schema(
  {
    organization: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      index: true,
    },
    memberEmail: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
      index: true,
    },
    memberName: {
      type: String,
      default: '',
    },
    ratedByEmail: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
    },
    ratedByName: {
      type: String,
      default: '',
    },
    score: {
      type: Number,
      required: true,
      min: 1,
      max: 100,
    },
    feedback: {
      type: String,
      default: '',
      trim: true,
      maxlength: 500,
    },
    periodDate: {
      type: String, // YYYY-MM-DD
      required: true,
      index: true,
    },
  },
  {
    timestamps: true,
  }
);

module.exports = mongoose.model('Performance', performanceSchema);
