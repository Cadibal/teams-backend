const mongoose = require('mongoose');

const taskSchema = new mongoose.Schema(
  {
    organization: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      index: true,
    },
    title: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
    description: {
      type: String,
      default: '',
      trim: true,
      maxlength: 1000,
    },
    type: {
      type: String,
      enum: ['self', 'assigned', 'request'],
      default: 'self',
      index: true,
    },
    status: {
      type: String,
      enum: ['pending_request', 'todo', 'in_progress', 'completed', 'declined'],
      default: 'todo',
      index: true,
    },
    priority: {
      type: String,
      enum: ['low', 'medium', 'high'],
      default: 'medium',
    },
    dueDate: {
      type: String, // YYYY-MM-DD
      required: true,
      index: true,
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
    assignedToEmail: {
      type: String,
      default: '',
      lowercase: true,
      trim: true,
      index: true,
    },
    assignedToName: {
      type: String,
      default: '',
    },
    requestedToEmail: {
      type: String,
      default: '',
      lowercase: true,
      trim: true,
      index: true,
    },
    completedAt: {
      type: Date,
      default: null,
    },
    subtasks: {
      type: [
        {
          text: { type: String, required: true, trim: true, maxlength: 140 },
          done: { type: Boolean, default: false },
        },
      ],
      default: [],
    },
    comments: {
      type: [
        {
          authorEmail: { type: String, required: true, lowercase: true, trim: true },
          authorName: { type: String, default: '' },
          text: { type: String, required: true, trim: true, maxlength: 600 },
          createdAt: { type: Date, default: Date.now },
        },
      ],
      default: [],
    },
  },
  {
    timestamps: true,
  }
);

module.exports = mongoose.model('Task', taskSchema);
