const mongoose = require('mongoose');

const memberSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    email: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
    },
    name: {
      type: String,
      default: '',
      trim: true,
    },
    photoURL: {
      type: String,
      default: '',
    },
    role: {
      type: String,
      enum: ['owner', 'admin', 'member'],
      default: 'member',
    },
    position: {
      type: String,
      default: '',
      trim: true,
      maxlength: 60,
    },
    customRole: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Role',
      default: null,
    },
    departmentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Department',
      default: null,
    },
    positionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Position',
      default: null,
    },
    hrmRole: {
      type: String,
      default: 'employee',
      trim: true,
    },
    reportsTo: {
      type: String,
      default: '',
      lowercase: true,
      trim: true,
    },
    addedAt: {
      type: Date,
      default: Date.now,
    },
  },
  { _id: false }
);

const organizationSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 80,
    },
    slug: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },
    description: {
      type: String,
      default: '',
      trim: true,
      maxlength: 280,
    },
    inviteCode: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      index: true,
    },
    owner: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    ownerEmail: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
    },
    members: {
      type: [memberSchema],
      default: [],
    },
  },
  {
    timestamps: true,
  }
);

organizationSchema.methods.toSafeJSON = function toSafeJSON(currentUserEmail) {
  const normalizedEmail = (currentUserEmail || '').toLowerCase();
  const isOwner = this.ownerEmail === normalizedEmail;
  const members = (this.members || []).map((m) => ({
    userId: m.user ? m.user.toString() : null,
    email: m.email,
    name: m.name || m.email.split('@')[0],
    photoURL: m.photoURL || '',
    role: m.role,
    position: m.position || '',
    customRoleId: m.customRole ? m.customRole.toString() : null,
    departmentId: m.departmentId ? m.departmentId.toString() : null,
    positionId: m.positionId ? m.positionId.toString() : null,
    hrmRole: m.role === 'owner' ? 'super_admin' : m.hrmRole || (m.role === 'admin' ? 'admin' : 'employee'),
    reportsTo: m.reportsTo || '',
    status: m.user ? 'active' : 'invited',
    addedAt: m.addedAt,
  }));

  const currentMember = members.find((m) => m.email === normalizedEmail);
  const myRole = isOwner ? 'owner' : currentMember?.role || 'member';

  return {
    id: this._id.toString(),
    name: this.name,
    slug: this.slug,
    description: this.description,
    inviteCode: this.inviteCode,
    ownerId: this.owner.toString(),
    ownerEmail: this.ownerEmail,
    memberCount: members.length,
    members,
    myRole,
    createdAt: this.createdAt,
    updatedAt: this.updatedAt,
  };
};

module.exports = mongoose.model('Organization', organizationSchema);
