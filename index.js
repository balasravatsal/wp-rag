import express from 'express';
import dotenv from 'dotenv';
import { answerQuestion, saveMessageToVectorDB } from './rag.js';

dotenv.config();

const app = express();
app.use(express.json());

const PORT = process.env.PORT ?? 3000;
const VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN;
const WHATSAPP_ACCESS_TOKEN = process.env.WHATSAPP_ACCESS_TOKEN;
const WHATSAPP_PHONE_NUMBER_ID = process.env.WHATSAPP_PHONE_NUMBER_ID;

validateEnv();
registerRoutes();
startServer();

function validateEnv() {
  if (!VERIFY_TOKEN) {
    console.warn('⚠️  Missing WHATSAPP_VERIFY_TOKEN. Meta will reject webhook verification.');
  }

  if (!WHATSAPP_ACCESS_TOKEN || !WHATSAPP_PHONE_NUMBER_ID) {
    console.warn('⚠️  Missing WhatsApp Cloud API credentials. Outbound replies will fail.');
  }
}

function registerRoutes() {
  app.get('/webhook', verifyWebhook);
  app.post('/webhook', processWebhookEvents);
}

function startServer() {
  app.listen(PORT, () => {
    console.log(`🚀 WhatsApp webhook server listening on port ${PORT}`);
  });
}

function verifyWebhook(req, res) {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === VERIFY_TOKEN) {
    console.log('✅ WhatsApp webhook verified');
    return res.status(200).send(challenge);
  }

  console.warn('❌ Webhook verification failed');
  return res.sendStatus(403);
}

async function processWebhookEvents(req, res) {
  try {
    const entries = req.body.entry ?? [];
    for (const entry of entries) {
      const changes = entry.changes ?? [];
      for (const change of changes) {
        const messages = change.value?.messages ?? [];
        for (const message of messages) {
          await handleIncomingMessage(message);
        }
      }
    }
  } catch (error) {
    console.error('Unexpected webhook payload', error);
  }

  res.sendStatus(200);
}

async function handleIncomingMessage(message) {
  const sender = message.from;
  const id = message.id;
  const text = message.text?.body;

  if (!text) {
    console.log('ℹ️ Received non-text message, skipping.');
    return;
  }

  console.log(`💬 WhatsApp message from ${sender}: ${text}`);

  await persistUserMessage({ id, sender, text });
  const reply = await buildReply({ sender, question: text });
  await sendWhatsAppMessage({ to: sender, body: reply });
}

async function persistUserMessage({ id, sender, text }) {
  try {
    await saveMessageToVectorDB({ id, text, sender });
  } catch (error) {
    console.error('Failed to store message in Pinecone', error);
  }
}

async function buildReply({ sender, question }) {
  try {
    return await answerQuestion({ sender, question });
  } catch (error) {
    console.error('Failed to generate answer', error);
    return 'Sorry, I had trouble thinking just now. Please try again.';
  }
}

async function sendWhatsAppMessage({ to, body }) {
  if (!WHATSAPP_ACCESS_TOKEN || !WHATSAPP_PHONE_NUMBER_ID) {
    console.warn('⚠️ WhatsApp credentials missing, cannot send reply.');
    return;
  }

  const payload = {
    messaging_product: 'whatsapp',
    to,
    type: 'text',
    text: { body },
  };

  const response = await fetch(
    `https://graph.facebook.com/v20.0/${WHATSAPP_PHONE_NUMBER_ID}/messages`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${WHATSAPP_ACCESS_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    }
  );

  if (!response.ok) {
    const errorBody = await response.text();
    console.error('Failed to send WhatsApp message', response.status, errorBody);
  } else {
    console.log(`✅ Reply sent to ${to}`);
  }
}
