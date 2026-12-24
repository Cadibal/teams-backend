const mongoose = require('mongoose');

const positionSchema = new mongoose.Schema(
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
    level: {
      type: Number,
      default: 40, // Head=100, Manager=80, Employee=40, Intern=10
      min: 1,
      max: 100,
    },
    canAssignTasks: {
      type: Boolean,
      default: false,
    },
    description: {
      type: String,
      default: '',
      trim: true,
      maxlength: 200,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
  },
  { timestamps: true }
);

positionSchema.index({ organization: 1, name: 1 }, { unique: true });

positionSchema.statics.DEFAULT_POSITIONS = [
  { name: 'Head', level: 100, canAssignTasks: true, description: 'Department head' },
  { name: 'Manager', level: 80, canAssignTasks: true, description: 'Team or department manager' },
  { name: 'Employee', level: 40, canAssignTasks: false, description: 'Full-time team member' },
  { name: 'Intern', level: 10, canAssignTasks: false, description: 'Trainee or intern' },
];

module.exports = mongoose.model('Position', positionSchema);
