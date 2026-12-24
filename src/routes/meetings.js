const express = require('express');
const mongoose = require('mongoose');
const User = require('../models/User');
const Organization = require('../models/Organization');
const Meeting = require('../models/Meeting');
const PermissionMatrix = require('../models/PermissionMatrix');
const { requireAuth } = require('../middleware/auth');
const { sendPushToEmails } = require('../utils/push');
const { logAudit } = require('../utils/audit');

const router = express.Router();

function isValidTime(val) {
  return typeof val === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(val);
}

function isValidDate(val) {
  return typeof val === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(val);
}

function timesOverlap(startA, endA, startB, endB) {
  return startA < endB && endA > startB;
}

async function resolveMeetingContext(req, res) {
  const user = await User.findOne({ firebaseUid: req.firebaseUser.uid });
  if (!user) {
    res.status(404).json({ error: 'User profile not found.' });
    return null;
  }

  const org = await Organization.findOne({
    $or: [
      { owner: user._id },
      { 'members.user': user._id },
      { 'members.email': user.email.toLowerCase() },
    ],
  });
  if (!org) {
    res.status(404).json({ error: 'Join or create an organization first.' });
    return null;
  }

  const email = user.email.toLowerCase();
  const member = org.members.find((m) => m.email === email);
  const myHrmRole =
    org.owner.toString() === user._id.toString() ||
    org.ownerEmail === email ||
    member?.role === 'owner'
      ? 'super_admin'
      : member?.hrmRole || (member?.role === 'admin' ? 'admin' : 'employee');
  const isOwnerOrAdmin = myHrmRole === 'super_admin' || myHrmRole === 'admin';
  const matrixDoc = await PermissionMatrix.findOne({ organization: org._id });
  const matrix = matrixDoc?.matrix || PermissionMatrix.DEFAULT_MATRIX;
  const meetingsPerm = isOwnerOrAdmin
    ? 'Full'
    : matrix[myHrmRole]?.meetings ||
      PermissionMatrix.DEFAULT_MATRIX[myHrmRole]?.meetings ||
      'Book & View';

  if (!isOwnerOrAdmin && meetingsPerm === 'No') {
    res.status(403).json({ error: 'You do not have access to Meetings.' });
    return null;
  }

  return {
    user,
    org,
    email,
    isOwnerOrAdmin,
    meetingsPerm,
    canBook: isOwnerOrAdmin || meetingsPerm === 'Full' || meetingsPerm === 'Book & View',
    canManageAll: isOwnerOrAdmin || meetingsPerm === 'Full',
  };
}

router.use(requireAuth);

// --- LIST MEETINGS ---
router.get('/', async (req, res, next) => {
  try {
    const ctx = await resolveMeetingContext(req, res);
    if (!ctx) return undefined;

    const filter = { organization: ctx.org._id };
    if (isValidDate(req.query.date)) {
      filter.date = req.query.date;
    }
    if (!ctx.canManageAll) {
      filter.$or = [
        { organizerEmail: ctx.email },
        { attendees: ctx.email },
      ];
    }

    const meetings = await Meeting.find(filter)
      .sort({ date: 1, startTime: 1 })
      .limit(120);

    return res.status(200).json({
      meetings: meetings.map((m) => m.toSafeJSON()),
      canBook: ctx.canBook,
      canManageAll: ctx.canManageAll,
    });
  } catch (error) {
    return next(error);
  }
});

// --- BOOK A MEETING ---
router.post('/', async (req, res, next) => {
  try {
    const ctx = await resolveMeetingContext(req, res);
    if (!ctx) return undefined;

    if (!ctx.canBook) {
      return res.status(403).json({
        error: 'You have view-only access to Meetings.',
      });
    }

    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    const date = req.body?.date;
    const startTime = req.body?.startTime;
    const endTime = req.body?.endTime;
    const mode = ['online', 'in_person', 'hybrid'].includes(req.body?.mode)
      ? req.body.mode
      : 'online';
    const room = typeof req.body?.room === 'string' ? req.body.room.trim() : '';
    const rawMeetingLink =
      typeof req.body?.meetingLink === 'string' ? req.body.meetingLink.trim() : '';
    if (rawMeetingLink && !/^https?:\/\//i.test(rawMeetingLink)) {
      return res.status(400).json({
        error: 'Meeting link must start with https:// or http://',
      });
    }
    const meetingLink = rawMeetingLink;
    const agenda =
      typeof req.body?.agenda === 'string' ? req.body.agenda.trim().slice(0, 600) : '';

    if (title.length < 2) {
      return res.status(400).json({ error: 'Meeting title must be at least 2 characters.' });
    }
    if (!isValidDate(date) || !isValidTime(startTime) || !isValidTime(endTime)) {
      return res.status(400).json({ error: 'Select a valid date, start time, and end time.' });
    }
    if (endTime <= startTime) {
      return res.status(400).json({ error: 'End time must be after start time.' });
    }

    // Room conflict detection for in-person / hybrid meetings
    if (room && (mode === 'in_person' || mode === 'hybrid')) {
      const sameRoomMeetings = await Meeting.find({
        organization: ctx.org._id,
        date,
        status: 'scheduled',
        room: { $regex: `^${room.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' },
      });

      const conflict = sameRoomMeetings.find((m) =>
        timesOverlap(startTime, endTime, m.startTime, m.endTime)
      );
      if (conflict) {
        return res.status(409).json({
          error: `"${room}" is already booked from ${conflict.startTime} to ${conflict.endTime} (${conflict.title}).`,
        });
      }
    }

    const orgEmails = new Set(ctx.org.members.map((m) => m.email.toLowerCase()));
    const rawAttendees = Array.isArray(req.body?.attendees) ? req.body.attendees : [];
    const attendees = Array.from(
      new Set(
        rawAttendees
          .filter((e) => typeof e === 'string')
          .map((e) => e.trim().toLowerCase())
          .filter((e) => orgEmails.has(e))
      )
    );

    const meeting = await Meeting.create({
      organization: ctx.org._id,
      title: title.slice(0, 120),
      agenda,
      date,
      startTime,
      endTime,
      mode,
      room,
      meetingLink,
      attendees,
      status: 'scheduled',
      createdBy: ctx.user._id,
      organizerEmail: ctx.email,
      organizerName: ctx.user.name || ctx.email.split('@')[0],
    });

    const notifyEmails = attendees.filter((e) => e !== ctx.email);
    if (notifyEmails.length > 0) {
      sendPushToEmails({
        recipientEmails: notifyEmails,
        title: `Meeting Booked • ${ctx.org.name}`,
        body: `${meeting.organizerName} scheduled "${meeting.title}" on ${date} (${startTime}–${endTime}).`,
        data: { type: 'meeting_booked', meetingId: meeting._id.toString() },
      });
    }

    logAudit({
      organizationId: ctx.org._id,
      actorEmail: ctx.email,
      actorName: ctx.user.name,
      action: 'BOOK_MEETING',
      module: 'meetings',
      target: meeting.title,
      details: `${date} ${startTime}-${endTime}${room ? ` (${room})` : ''}`,
    });

    return res.status(201).json({
      message: `Meeting "${meeting.title}" booked.`,
      meeting: meeting.toSafeJSON(),
    });
  } catch (error) {
    return next(error);
  }
});

// --- UPDATE STATUS ---
router.patch('/:id', async (req, res, next) => {
  try {
    const ctx = await resolveMeetingContext(req, res);
    if (!ctx) return undefined;
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid meeting ID.' });
    }

    const meeting = await Meeting.findOne({
      _id: req.params.id,
      organization: ctx.org._id,
    });
    if (!meeting) return res.status(404).json({ error: 'Meeting not found.' });

    if (!ctx.canManageAll && meeting.organizerEmail !== ctx.email) {
      return res.status(403).json({
        error: 'Only the organizer or admin can update this meeting.',
      });
    }

    if (['scheduled', 'completed', 'cancelled'].includes(req.body?.status)) {
      meeting.status = req.body.status;
    }

    await meeting.save();
    return res.status(200).json({
      message: `Meeting marked as ${meeting.status}.`,
      meeting: meeting.toSafeJSON(),
    });
  } catch (error) {
    return next(error);
  }
});

// --- DELETE MEETING ---
router.delete('/:id', async (req, res, next) => {
  try {
    const ctx = await resolveMeetingContext(req, res);
    if (!ctx) return undefined;
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid meeting ID.' });
    }

    const meeting = await Meeting.findOne({
      _id: req.params.id,
      organization: ctx.org._id,
    });
    if (!meeting) return res.status(404).json({ error: 'Meeting not found.' });

    if (!ctx.canManageAll && meeting.organizerEmail !== ctx.email) {
      return res.status(403).json({
        error: 'Only the organizer or admin can delete this meeting.',
      });
    }

    await meeting.deleteOne();
    logAudit({
      organizationId: ctx.org._id,
      actorEmail: ctx.email,
      actorName: ctx.user.name,
      action: 'DELETE_MEETING',
      module: 'meetings',
      target: meeting.title,
    });

    return res.status(200).json({ message: 'Meeting deleted.' });
  } catch (error) {
    return next(error);
  }
});

module.exports = router;
