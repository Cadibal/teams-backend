const mongoose = require('mongoose');

const meetingSchema = new mongoose.Schema(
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
    agenda: {
      type: String,
      default: '',
      trim: true,
      maxlength: 600,
    },
    date: {
      type: String, // YYYY-MM-DD
      required: true,
      index: true,
    },
    startTime: {
      type: String, // HH:mm
      required: true,
    },
    endTime: {
      type: String, // HH:mm
      required: true,
    },
    mode: {
      type: String,
      enum: ['online', 'in_person', 'hybrid'],
      default: 'online',
    },
    room: {
      type: String,
      default: '',
      trim: true,
      maxlength: 80,
    },
    meetingLink: {
      type: String,
      default: '',
      trim: true,
      maxlength: 300,
    },
    attendees: {
      type: [String],
      default: [],
    },
    status: {
      type: String,
      enum: ['scheduled', 'completed', 'cancelled'],
      default: 'scheduled',
      index: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    organizerEmail: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
    },
    organizerName: {
      type: String,
      default: '',
    },
  },
  { timestamps: true }
);

meetingSchema.methods.toSafeJSON = function toSafeJSON() {
  return {
    id: this._id.toString(),
    title: this.title,
    agenda: this.agenda,
    date: this.date,
    startTime: this.startTime,
    endTime: this.endTime,
    mode: this.mode,
    room: this.room,
    meetingLink: this.meetingLink,
    attendees: this.attendees || [],
    status: this.status,
    organizerEmail: this.organizerEmail,
    organizerName: this.organizerName,
    createdAt: this.createdAt,
  };
};

module.exports = mongoose.model('Meeting', meetingSchema);
