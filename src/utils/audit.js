const AuditLog = require('../models/AuditLog');

async function logAudit({
  organizationId,
  actorEmail,
  actorName,
  action,
  module,
  target = '',
  details = '',
}) {
  try {
    if (!organizationId || !actorEmail) return;
    await AuditLog.create({
      organization: organizationId,
      actorEmail: String(actorEmail).toLowerCase(),
      actorName: actorName || String(actorEmail).split('@')[0],
      action,
      module,
      target: String(target || ''),
      details: String(details || '').slice(0, 500),
    });
  } catch (err) {
    console.error('Audit log error:', err.message);
  }
}

module.exports = { logAudit };
