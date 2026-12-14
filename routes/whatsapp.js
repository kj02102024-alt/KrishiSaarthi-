import express from 'express';
import axios from 'axios';
import Pharmacovigilance from '../models/Pharmacovigilance.js';
import Subject from '../models/Subject.js';
import Trial from '../models/Trial.js';
import AuditLog from '../models/AuditLog.js';

const router = express.Router();

// ============================================================================
// WHATSAPP CLOUD API (META) — CTMS CORE INTEGRATION
// ============================================================================
// Core principle: every CTMS action (adverse event, trial reminder,
// consent check-in) is communicated via WhatsApp to investigators,
// subjects, and safety officers.
//
// Env required:
//   WHATSAPP_TOKEN          — Meta WhatsApp Cloud API access token
//   WHATSAPP_PHONE_NUMBER_ID — The phone number ID from Meta
//   WHATSAPP_VERIFY_TOKEN   — Your verify token for webhook handshake
//   PUBLIC_BASE_URL         — https://<your-app>.onrender.com (for webhook)
// ============================================================================

const WHATSAPP_TOKEN = process.env.WHATSAPP_TOKEN;
const WHATSAPP_PHONE_NUMBER_ID = process.env.WHATSAPP_PHONE_NUMBER_ID;
const WHATSAPP_VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN;
const GRAPH_VERSION = 'v22.0';
const WHATSAPP_API_BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;

/**
 * Send a WhatsApp text message via Meta Cloud API
 */
async function sendWhatsAppText(to, message) {
  if (!WHATSAPP_TOKEN || !WHATSAPP_PHONE_NUMBER_ID) {
    throw new Error('WhatsApp Cloud API not configured (missing WHATSAPP_TOKEN / WHATSAPP_PHONE_NUMBER_ID)');
  }
  // Normalize recipient: ensure country code prefix, strip spaces/plus
  const normalizedTo = String(to).replace(/[^0-9]/g, '');
  const res = await axios.post(
    `${WHATSAPP_API_BASE}/${WHATSAPP_PHONE_NUMBER_ID}/messages`,
    {
      messaging_product: 'whatsapp',
      to: normalizedTo,
      type: 'text',
      text: { body: message },
    },
    {
      headers: {
        Authorization: `Bearer ${WHATSAPP_TOKEN}`,
        'Content-Type': 'application/json',
      },
    }
  );
  return res.data;
}

/**
 * Send a WhatsApp template message (useful for alerts / OTP-style notifications)
 */
async function sendWhatsAppTemplate(to, templateName, languageCode = 'en', parameters = []) {
  if (!WHATSAPP_TOKEN || !WHATSAPP_PHONE_NUMBER_ID) {
    throw new Error('WhatsApp Cloud API not configured');
  }
  const normalizedTo = String(to).replace(/[^0-9]/g, '');
  const res = await axios.post(
    `${WHATSAPP_API_BASE}/${WHATSAPP_PHONE_NUMBER_ID}/messages`,
    {
      messaging_product: 'whatsapp',
      to: normalizedTo,
      type: 'template',
      template: {
        name: templateName,
        language: { code: languageCode },
        components: parameters.length
          ? [{ type: 'body', parameters: parameters.map((p) => ({ type: 'text', text: p })) }]
          : [],
      },
    },
    {
      headers: {
        Authorization: `Bearer ${WHATSAPP_TOKEN}`,
        'Content-Type': 'application/json',
      },
    }
  );
  return res.data;
}

/**
 * GET /api/whatsapp/webhook
 * Meta webhook verification handshake.
 * Subscribe your webhook in Meta Dashboard to:
 *   https://<your-app>.onrender.com/api/whatsapp/webhook
 *   Verify token: WHATSAPP_VERIFY_TOKEN
 */
router.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === WHATSAPP_VERIFY_TOKEN) {
    console.log('✅ WhatsApp webhook verified');
    return res.status(200).send(challenge);
  }
  if (mode === 'subscribe') {
    console.warn('⚠️ WhatsApp webhook verify token mismatch');
    return res.status(403).json({ success: false, error: 'Verification token mismatch' });
  }
  res.status(200).send('WhatsApp webhook endpoint active');
});

/**
 * POST /api/whatsapp/webhook
 * Receives incoming WhatsApp messages from subjects / investigators.
 * Parses the message, logs it, and can trigger CTMS actions.
 */
router.post('/webhook', async (req, res) => {
  try {
    const body = req.body;

    // Meta sends an object; ignore non-message webhooks gracefully
    if (body.object !== 'whatsapp_business_account') {
      return res.status(200).json({ success: true, ignored: true });
    }

    for (const entry of body.entry || []) {
      for (const change of entry.changes || []) {
        const value = change.value || {};
        const messages = value.messages || [];

        for (const message of messages) {
          const from = message.from; // sender phone number
          const timestamp = message.timestamp;
          const text = message.text ? message.text.body : '';
          const messageId = message.id;

          console.log(`📩 WhatsApp inbound from ${from}: ${text}`);

          // Log the inbound message to audit trail
          await AuditLog.logAction({
            user: { userId: 'WHATSAPP-SYSTEM', name: 'WhatsApp Cloud API', role: 'System' },
            action: 'EXPORT_FHIR_RESOURCE', // reuse closest enum; message inbound
            entityType: 'System',
            entityId: messageId,
            modifiedField: 'WhatsApp Inbound Message',
            newValue: { from, timestamp, message: text },
          }).catch(() => {});

          // ==================================================================
          // CTMS COMMAND PARSING (subjects / investigators can query via WhatsApp)
          // ==================================================================
          const lower = text.toLowerCase().trim();

          if (lower.startsWith('/status')) {
            // /status <subjectId> — return latest subject status
            const parts = lower.split(/\s+/);
            const subjectId = parts[1];
            if (subjectId) {
              const subject = await Subject.findOne({ subjectId }).lean();
              if (subject) {
                await sendWhatsAppText(
                  from,
                  `*CTMS Subject Status*\nSubject: ${subject.subjectId}\nTrial: ${subject.trialId}\nStatus: ${subject.status}\nPrakriti (V/P/K): ${subject.ayurvedaParameters?.prakriti?.vata}/${subject.ayurvedaParameters?.prakriti?.pitta}/${subject.ayurvedaParameters?.prakriti?.kapha}`
                ).catch(() => {});
              } else {
                await sendWhatsAppText(from, `Subject ${subjectId} not found in CTMS.`).catch(() => {});
              }
            }
          } else if (lower.startsWith('/ae') || lower.startsWith('/adverseevent')) {
            // /ae <subjectId> — report adverse event (placeholder: logs intent)
            await sendWhatsAppText(
              from,
              'Adverse Event reporting via WhatsApp received. Please use the CTMS portal to file the formal NDCT 2019 report.'
            ).catch(() => {});
          } else {
            await sendWhatsAppText(
              from,
              'Welcome to AIIA CTMS WhatsApp.\nCommands:\n/status <SubjectId> — check subject status\n/ae — adverse event info\nType /help for menu.'
            ).catch(() => {});
          }
        }
      }
    }

    // Must acknowledge Meta with 200 quickly to avoid redelivery
    return res.status(200).json({ success: true, received: true });
  } catch (err) {
    console.error('WhatsApp webhook error:', err.message);
    return res.status(200).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/whatsapp/send
 * Send an outbound WhatsApp message from the CTMS dashboard.
 * Body: { to, message } or { to, templateName, parameters }
 */
router.post('/send', async (req, res) => {
  try {
    const { to, message, templateName, parameters } = req.body;

    if (!to) {
      return res.status(400).json({ success: false, error: 'Recipient (to) is required' });
    }

    let result;
    if (templateName) {
      result = await sendWhatsAppTemplate(to, templateName, 'en', parameters || []);
    } else if (message) {
      result = await sendWhatsAppText(to, message);
    } else {
      return res.status(400).json({ success: false, error: 'Provide either message or templateName' });
    }

    await AuditLog.logAction({
      user: { userId: 'WHATSAPP-SYSTEM', name: 'CTMS WhatsApp', role: 'System' },
      action: 'EXPORT_FHIR_RESOURCE',
      entityType: 'System',
      entityId: 'whatsapp-outbound',
      modifiedField: 'WhatsApp Outbound Message',
      newValue: { to, templateName, message },
    }).catch(() => {});

    return res.json({ success: true, whatsapp: result });
  } catch (err) {
    console.error('WhatsApp send error:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/whatsapp/alert-adverse-event
 * Internal: notify investigator / safety officer of a new SAE via WhatsApp.
 * Used after Pharmacovigilance report is saved.
 */
router.post('/alert-adverse-event', async (req, res) => {
  try {
    const { eventId, subjectId, trialId, severityLevel, reportedSymptoms, reportedBy } = req.body;

    const message = `
*CTMS Safety Alert — NDCT 2019*
Event: ${eventId}
Subject: ${subjectId}
Trial: ${trialId}
Severity: ${severityLevel}
Symptoms: ${(reportedSymptoms || []).join(', ')}
Reported by: ${reportedBy || 'System'}

Please review in the CTMS portal immediately.
`.trim();

    // TODO: wire to recipient phone from Subject/Trial record when available
    console.log('🚨 WhatsApp SAE alert prepared:', message);

    return res.json({ success: true, alertPrepared: true, message });
  } catch (err) {
    console.error('WhatsApp SAE alert error:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

export default router;
