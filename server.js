// server.js
require('dotenv').config();
const express = require('express');
const http = require('http');
const cors = require('cors');
const { OpenAI } = require('openai');
const fs = require('fs');
const path = require('path');
const twilio = require('twilio');
const { v4: uuidv4 } = require('uuid');
const { google } = require('googleapis');
const axios = require('axios');
const cron = require('node-cron');

// --- Polyfill de fetch (por si el runtime no lo trae) ---
if (typeof fetch === 'undefined') {
  global.fetch = (...args) => import('node-fetch').then(({ default: f }) => f(...args));
}

// --- OpenAI ---
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// --- Twilio client (para envíos salientes) ---
const twilioClient = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
const WHATSAPP_FROM = process.env.TWILIO_WHATSAPP_FROM; // ej: "whatsapp:+14155238886"

// --- GOOGLE OAUTH CLIENT ---
function getOAuth2Client() {
  const {
    GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET,
    GOOGLE_REDIRECT_URI,
    GOOGLE_REFRESH_TOKEN
  } = process.env;

  const oAuth2Client = new google.auth.OAuth2(
    GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET,
    GOOGLE_REDIRECT_URI
  );
  if (GOOGLE_REFRESH_TOKEN) {
    oAuth2Client.setCredentials({ refresh_token: GOOGLE_REFRESH_TOKEN });
  }
  return oAuth2Client;
}

// --- CALENDAR HELPERS ---
async function createCalendarEvent({ summary, description, startISO, endISO, attendeesEmails = [] }) {
  const auth = getOAuth2Client();
  const calendar = google.calendar({ version: "v3", auth });

  const event = {
    summary: summary || "Evento",
    description: description || "",
    start: { dateTime: startISO },
    end: { dateTime: endISO || new Date(Date.parse(startISO) + 60 * 60 * 1000).toISOString() },
    attendees: (attendeesEmails || []).map(email => ({ email })),
    reminders: { useDefault: true }
  };

  const calendarId = process.env.GOOGLE_CALENDAR_ID || "primary";
  const res = await calendar.events.insert({ calendarId, requestBody: event });
  return res.data;
}

// --- INTENT: decidir si es recordatorio local o evento de calendario ---
async function classifyAndExtractIntent(userText) {
  const sys = `Sos un parser. Tu única salida debe ser JSON válido sin explicación.
{
  "intent": "calendar_event" | "local_reminder" | "none",
  "summary": "string",
  "description": "string",
  "startISO": "YYYY-MM-DDTHH:mm:ssZ | ''",
  "endISO": "YYYY-MM-DDTHH:mm:ssZ | ''",
  "attendees": ["correo@ej.com", "..."]
}
Reglas:
- Si el usuario pide "agendar", "reunión", "turno", "cita", o da fecha/hora concreta -> intent = "calendar_event".
- Si dice "recordame", "acordate", "guardame", sin fecha clara -> intent = "local_reminder".
- Si hay fecha/hora clara pero dice "recordame", interpretá como calendar_event.
- Cuando haya hora pero no duración, poné endISO = startISO + 60 minutos.
- startISO/endISO en formato ISO UTC (si no podés inferir, dejá '').`;

  const completion = await openai.chat.completions.create({
    model: "gpt-4o-mini",
    temperature: 0,
    messages: [
      { role: "system", content: sys },
      { role: "user", content: userText }
    ],
    max_tokens: 300
  });

  let data = { intent: "none", summary: "", description: "", startISO: "", endISO: "", attendees: [] };
  try { data = JSON.parse(completion.choices?.[0]?.message?.content || "{}"); } catch (_) {}
  return data;
}

// --- PERSISTENCIA LIGERA (JSON) ---
const DB_PATH = path.join(__dirname, 'memory.json');
let db = { users: {}, reminders: [] };
if (fs.existsSync(DB_PATH)) {
  try { db = JSON.parse(fs.readFileSync(DB_PATH, 'utf8')); }
  catch (e) { console.error('No pude leer memory.json', e); }
}
const saveDB = () => fs.writeFileSync(DB_PATH, JSON.stringify(db, null, 2));

// --- RECORDATORIOS RELATIVOS A EVENTOS (enviar por WhatsApp) ---
async function scheduleReminder(eventId, eventSummary, startISO, minutesBefore, toWaNumber) {
  if (!startISO || !toWaNumber) return;
  const eventDate = new Date(startISO);
  const reminderTime = new Date(eventDate.getTime() - minutesBefore * 60 * 1000);
  const delay = reminderTime.getTime() - Date.now();
  if (delay <= 0) {
    console.log("⏰ La hora de recordatorio ya pasó");
    return;
  }

  setTimeout(async () => {
    const msg = `⏰ Recordatorio: "${eventSummary}" en ${minutesBefore} minutos.`;
    try {
      await twilioClient.messages.create({
        from: WHATSAPP_FROM,
        to: toWaNumber,
        body: msg
      });
      console.log(`Recordatorio WA → ${toWaNumber}: ${msg}`);
    } catch (e) {
      console.error("Error enviando recordatorio WA:", e.message);
    }
  }, delay);

  console.log(`⏰ Recordatorio programado: ${eventSummary} (${minutesBefore} min antes)`);
}

// --- RESUMEN DEL DÍA (eventos + recordatorios locales) ---
async function getDayDigestForUser(identity) {
  const auth = getOAuth2Client();
  const calendar = google.calendar({ version: "v3", auth });

  const now = new Date();
  const in24h = new Date(now.getTime() + 24 * 60 * 60 * 1000);

  let eventsText = "• (Sin eventos en Google Calendar)";
  try {
    const calendarId = process.env.GOOGLE_CALENDAR_ID || "primary";
    const ev = await calendar.events.list({
      calendarId,
      timeMin: now.toISOString(),
      timeMax: in24h.toISOString(),
      singleEvents: true,
      orderBy: "startTime",
    });
    const items = ev.data.items || [];
    if (items.length) {
      eventsText = items.map(e => {
        const startISO = e.start?.dateTime || e.start?.date || e.start;
        const when = startISO ? new Date(startISO).toLocaleString("es-AR", {
          day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit"
        }) : "(sin hora)";
        return `• ${when} — ${e.summary || "(Sin título)"}`;
      }).join("\n");
    }
  } catch (e) {
    eventsText = "• (No se pudo leer Calendar)";
    console.error("Digest Calendar error:", e.message);
  }

  const userRems = (db.reminders || [])
    .filter(r => r.identity === identity && !r.done && r.dueAt && r.dueAt <= in24h.getTime());
  const remText = userRems.length
    ? userRems.map(r => {
        const when = new Date(r.dueAt).toLocaleTimeString("es-AR", { hour: "2-digit", minute: "2-digit" });
        return `• ${when} — ${r.text}`;
      }).join("\n")
    : "• (Sin recordatorios locales)";

  return (
`📋 *Resumen del día*

🗓️ *Eventos (próximas 24h)*:
${eventsText}

⏰ *Recordatorios locales*:
${remText}`
  );
}

// --- APP & SERVER ---
const app = express();
const server = http.createServer(app);

app.use(cors());
app.use(express.json());

// --- TWILIO VOICE: saludo + bucle ---
app.post("/voice", (req, res) => {
  const twiml = new twilio.twiml.VoiceResponse();
  twiml.say({ voice: "alice", language: "es-ES" }, "Hola, soy tu asistente. Decime algo y te respondo.");
  twiml.record({ action: "/process_voice", transcribe: true, maxLength: 10, playBeep: true });
  res.type("text/xml").send(twiml.toString());
});

app.post("/process_voice", express.urlencoded({ extended: false }), async (req, res) => {
  try {
    const userText = req.body.TranscriptionText || "No entendí bien.";
    const aiResponse = await openai.chat.completions.create({
      model: "gpt-4o-mini",
      messages: [
        { role: "system", content: "Sos un asistente amable y natural. Respondé breve porque es una llamada de voz." },
        { role: "user", content: userText }
      ],
      max_tokens: 80
    });
    const reply = aiResponse.choices[0].message.content;

    const mp3 = await openai.audio.speech.create({
      model: "gpt-4o-mini-tts",
      voice: "alloy",
      input: reply
    });

    const buffer = Buffer.from(await mp3.arrayBuffer());
    const filename = `${uuidv4()}.mp3`;
    const filepath = path.join(__dirname, "tts", filename);
    fs.mkdirSync(path.join(__dirname, "tts"), { recursive: true });
    fs.writeFileSync(filepath, buffer);

    const twiml = new twilio.twiml.VoiceResponse();
    twiml.play(`${req.protocol}://${req.get("host")}/tts/${filename}`);
    twiml.record({ action: "/process_voice", transcribe: true, maxLength: 10, playBeep: true });
    res.type("text/xml").send(twiml.toString());
  } catch (e) {
    console.error("process_voice error:", e.message);
    const twiml = new twilio.twiml.VoiceResponse();
    twiml.say({ voice: "alice", language: "es-ES" }, "Tuvimos un problemita. Corto acá.");
    res.type("text/xml").send(twiml.toString());
  }
});

// --- Recordatorios locales recurrentes (disparo) ---
setInterval(() => {
  const now = Date.now();
  const due = db.reminders.filter(r => !r.done && r.dueAt <= now);
  due.forEach(async r => {
    try {
      await twilioClient.messages.create({
        from: WHATSAPP_FROM,
        to: r.identity, // número whatsapp:+54...
        body: `⏰ Recordatorio: ${r.text}`
      });
      console.log(`⏰ Recordatorio disparado a ${r.identity}: ${r.text}`);
    } catch (e) {
      console.error("Error enviando recordatorio local:", e.message);
    }
    r.done = true;
  });
  if (due.length) saveDB();
}, 5000);

// --- CRON: Enviar resumen diario 06:30 por WhatsApp ---
cron.schedule("30 6 * * *", async () => {
  console.log("⏰ Ejecutando resumen diario (06:30)...");
  for (const id of Object.keys(db.users)) {
    try {
      const digest = await getDayDigestForUser(id);
      await twilioClient.messages.create({
        from: WHATSAPP_FROM,
        to: id, // clave user en db.users = número whatsapp del usuario
        body: digest
      });
      console.log(`📋 Resumen enviado a ${id}`);
    } catch (e) {
      console.error(`Error enviando resumen a ${id}:`, e.message);
    }
  }
}, { timezone: 'America/Argentina/Buenos_Aires' });

// --- WhatsApp helpers ---
function splitForWhatsApp(text, maxLen = 1200) {
  const parts = [];
  let chunk = '';
  for (const line of String(text).split('\n')) {
    if ((chunk + '\n' + line).length > maxLen) {
      if (chunk) parts.push(chunk);
      chunk = line;
    } else {
      chunk = chunk ? chunk + '\n' + line : line;
    }
  }
  if (chunk) parts.push(chunk);
  return parts;
}

// --- Webhook WhatsApp (texto + audios + calendar) ---
app.post("/webhook/whatsapp", express.urlencoded({ extended: false }), async (req, res) => {
  const MessagingResponse = twilio.twiml.MessagingResponse;
  const twiml = new MessagingResponse();

  let userMessage = req.body.Body || "";
  const from = req.body.From || "whatsapp:+000"; // ej: "whatsapp:+5493..."
  const numMedia = parseInt(req.body.NumMedia || "0", 10);

  // Registrar usuario si no existe
  db.users[from] = db.users[from] || { prefs: {} };
  saveDB();

  // Detectar y guardar nombre del usuario
  let nombre = db.users[from]?.prefs?.name || null;
  const match = userMessage.match(/\b(me llamo|soy|mi nombre es)\s+([A-Za-zÁÉÍÓÚÑáéíóúñ]+)\b/i);
  if (match) {
    nombre = match[2].trim();
    const apodos = { "claudio": "Clau", "roberto": "Robert", "isabel": "Isa", "martina": "Martu", "alejandro": "Ale", "fernando": "Fer" };
    db.users[from].prefs.name = nombre;
    db.users[from].prefs.nickname = apodos[nombre.toLowerCase()] || nombre;
    saveDB();
    twiml.message(`¡Encantado, ${db.users[from].prefs.nickname}! Voy a recordarlo.`);
    return res.type("text/xml").send(twiml.toString());
  }

  // Si viene audio, lo bajo y lo transcribo
  if (numMedia > 0) {
    const mediaUrl = req.body.MediaUrl0;
    const contentType = req.body.MediaContentType0 || "";
    if (contentType.startsWith("audio")) {
      try {
        const mediaResp = await axios.get(mediaUrl, {
          responseType: "arraybuffer",
          auth: { username: process.env.TWILIO_ACCOUNT_SID, password: process.env.TWILIO_AUTH_TOKEN }
        });
        const tmpDir = path.join(__dirname, "tmp");
        fs.mkdirSync(tmpDir, { recursive: true });
        const tmpPath = path.join(tmpDir, `wa-${Date.now()}.ogg`);
        fs.writeFileSync(tmpPath, mediaResp.data);

        const transcription = await openai.audio.transcriptions.create({
          file: fs.createReadStream(tmpPath),
          model: "whisper-1",
          language: "es"
        });
        userMessage += " " + (transcription.text || "");
        fs.unlinkSync(tmpPath);
      } catch (e) {
        console.error("Transcripción WA error:", e.message);
      }
    }
  }

  // INTENTS (calendar / reminder)
  try {
    const intent = await classifyAndExtractIntent(userMessage);

    if (intent.intent === "calendar_event" && intent.startISO) {
      try {
        const event = await createCalendarEvent({
          summary: intent.summary || "Evento",
          description: intent.description || `Creado por tu asistente`,
          startISO: intent.startISO,
          endISO: intent.endISO,
          attendeesEmails: intent.attendees || []
        });

        // Programar recordatorio 60 minutos antes del evento
        scheduleReminder(event.id, event.summary, intent.startISO, 60, from);

        const cuando = new Date(event.start.dateTime || event.start.date).toLocaleString("es-AR", {
          day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit"
        });

        twiml.message(`✅ Agendado: *${event.summary}* el ${cuando}`);
        return res.type("text/xml").send(twiml.toString());
      } catch (e) {
        console.error("Calendar error (WA):", e.message);
        twiml.message("⚠️ No pude crear el evento en Google Calendar. Probá con fecha y hora claras (ej: 'jueves 10:00').");
        return res.type("text/xml").send(twiml.toString());
      }
    }

    if (intent.intent === "local_reminder" && !intent.startISO) {
      const r = { id: `r_${Date.now()}`, identity: from, text: intent.summary || userMessage, dueAt: Date.now() + 30 * 60 * 1000, done: false };
      db.reminders.push(r); saveDB();
      twiml.message("📝 Listo, te lo guardé como recordatorio. Si querés hora exacta decime: 'recordame hoy a las 21 ...'.");
      return res.type("text/xml").send(twiml.toString());
    }
  } catch (e) {
    console.error("Intent WA error:", e.message);
  }

  // Conversación normal con OpenAI
  const systemMsg = nombre
    ? `Sos un asistente argentino, amable y natural. El usuario se llama ${nombre}, tratálo con confianza como "${db.users[from].prefs.nickname}".`
    : "Sos un asistente argentino, amable y natural.";

  try {
    const aiResponse = await openai.chat.completions.create({
      model: "gpt-4o-mini",
      messages: [
        { role: "system", content: systemMsg },
        { role: "user", content: userMessage }
      ],
      max_tokens: 800,
      temperature: 0.9
    });

    const reply = aiResponse.choices[0].message.content;

    // Enviar en partes si es largo
    splitForWhatsApp(reply).forEach(c => twiml.message(c));

    // Adjuntar audio TTS opcional
    try {
      const mp3 = await openai.audio.speech.create({
        model: "gpt-4o-mini-tts",
        voice: "alloy",
        input: reply
      });
      const buffer = Buffer.from(await mp3.arrayBuffer());
      const filename = `wa-${Date.now()}.mp3`;
      const outDir = path.join(__dirname, "tts");
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, filename), buffer);
      const publicUrl = `${req.protocol}://${req.get("host")}/tts/${filename}`;
      const m = twiml.message("");
      m.media(publicUrl);
    } catch (e) {
      console.warn("No se pudo adjuntar audio TTS en WA:", e.message);
    }

    return res.type("text/xml").send(twiml.toString());
  } catch (error) {
    console.error("❌ Error en WhatsApp webhook:", error.message);
    twiml.message("⚠️ Lo siento, tuve un problema procesando tu mensaje.");
    res.type("text/xml").send(twiml.toString());
  }
});

// --- OAuth2: generar link ---
app.get("/get_token", (req, res) => {
  const oAuth2Client = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REDIRECT_URI
  );

  const authUrl = oAuth2Client.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: ["https://www.googleapis.com/auth/calendar"],
  });

  res.send(`
    <p>CLIENT_ID: ${process.env.GOOGLE_CLIENT_ID || "(vacío)"}</p>
    <p>REDIRECT_URI: ${process.env.GOOGLE_REDIRECT_URI || "(vacío)"}</p>
    <a href="${authUrl}" target="_blank">Autorizar con Google</a>
  `);
});

// --- OAuth2: callback para capturar refresh_token ---
app.get("/oauth2callback", async (req, res) => {
  const code = req.query.code;
  if (!code) return res.send("No code provided");
  try {
    const auth = getOAuth2Client();
    const { tokens } = await auth.getToken(code);
    res.send(`
      <h1>✅ Autorización exitosa</h1>
      <p>Agregá este refresh token a Railway como GOOGLE_REFRESH_TOKEN:</p>
      <pre style="background:#f4f4f4;padding:20px;border-radius:5px;">${tokens.refresh_token || 'Ya existe un refresh token activo'}</pre>
    `);
  } catch (e) {
    res.send(`Error: ${e.message}`);
  }
});

// --- SERVER START ---
const appStatic = express.static(path.join(__dirname, "tts")); // solo para servir mp3 TTS
app.use("/tts", appStatic);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`🚀 Asistente (WA+Voice) en puerto ${PORT}`));
