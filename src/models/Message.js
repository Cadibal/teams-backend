const mongoose = require('mongoose');

const messageSchema = new mongoose.Schema(
  {
    organization: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      index: true,
    },
    sender: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    senderEmail: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
    },
    senderName: {
      type: String,
      default: '',
      trim: true,
    },
    senderPhotoURL: {
      type: String,
      default: '',
    },
    senderRoleLabel: {
      type: String,
      default: 'Member',
    },
    text: {
      type: String,
      required: true,
      trim: true,
      maxlength: 1500,
    },
  },
  {
    timestamps: true,
  }
);

messageSchema.index({ organization: 1, createdAt: 1 });

module.exports = mongoose.model('Message', messageSchema);
