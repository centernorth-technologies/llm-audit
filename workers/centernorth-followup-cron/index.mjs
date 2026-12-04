import {readJSON} from '../delivery.mjs';
import {durableSend,escapeHTML as e} from '../delivery.mjs';
import {brandedEmail} from '../email-brand.mjs';
import {contactURL} from '../../shared/offers.mjs';
/**
 * follow-up-cron.js
 * CenterNorth Technologies — AI Visibility Report Follow-Up Workflow
 *
 * Trigger: Cloudflare Cron (runs daily at 9:00 AM CT)
 * Actions:
 *   1. Read all "active" contacts from Google Sheets
 *   2. For each contact, determine which follow-up day they're on
 *   3. Skip if: already sent today, sequence stopped, contact replied, booking detected
 *   4. Send appropriate follow-up email
 *   5. Update contact row + log the send
 *
 * Cron schedule in wrangler.toml:
 *   [triggers]
 *   crons = ["0 14 * * *"]   # 14:00 UTC = 9:00 AM CT
 *
 * Same secrets as report-complete.js
 */

// Days in sequence (relative to created_at)
const SEQUENCE_DAYS = [1, 2, 3, 4, 9];

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runFollowUpSequence(env));
  },

  // Allow manual trigger via GET for testing
  async fetch(request, env) {
    const authHeader = request.headers.get("X-Worker-Secret");
    if (!env.WORKER_SECRET || authHeader !== env.WORKER_SECRET) {
      return new Response("Unauthorized", { status: 401 });
    }
    const path=new URL(request.url).pathname;
    if(path==='/stop'||path==='/reply')return stopSequenceHandler.fetch(request,env);
    if(request.method==='POST'&&path==='/'){const event=await readJSON(request.clone());if(event.reason==='replied')return stopSequenceHandler.fetch(request,env);return new Response('Use a reply event or authenticated GET trigger',{status:400});}
    if(path==='/health'){let integrations;if(new URL(request.url).searchParams.get('verify')==='1'){const accessToken=await getGmailAccessToken(env);const reply=await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=1&q='+encodeURIComponent('from:centernorth-controlled-test@example.invalid'),{headers:{Authorization:'Bearer '+accessToken}});const active=await getActiveContacts(env,accessToken);integrations={credentialVersion:env.GOOGLE_REFRESH_TOKEN_V2?'v2':'legacy',gmailReadAccess:reply.ok,replyStatus:reply.status,sheets:true,activeSequences:active.length};}return Response.json({integrations,scheduleDays:SEQUENCE_DAYS,templates:SEQUENCE_DAYS.map(day=>({day,subject:getFollowUpSubject({company:'Controlled test'},day),html:buildFollowUpEmail({name:'Controlled Test',company:'Controlled test',insights:[]},day,contactURL)}))});}
    const result = await runFollowUpSequence(env);
    return Response.json(result);
  },
};

// ────────────────────────────────────────────────────────────────────────────
// MAIN SEQUENCE RUNNER
// ────────────────────────────────────────────────────────────────────────────

async function runFollowUpSequence(env) {
  const accessToken = await getGmailAccessToken(env);
  const contacts = await getActiveContacts(env, accessToken);

  const results = { processed: 0, sent: 0, skipped: 0, stopped: 0, errors: [] };

  for (const contact of contacts) {
    results.processed++;
    try {
      const outcome = await processContact(contact, accessToken, env);
      if (outcome === "sent") results.sent++;
      else if (outcome === "skipped") results.skipped++;
      else if (outcome === "stopped") results.stopped++;
    } catch (err) {
      console.error(`Error processing contact ${contact.contactId}:`, err);
      results.errors.push({ contactId: contact.contactId, error: err.message });
    }
  }

  console.log("Cron run complete:", results);
  return results;
}

async function processContact(contact, accessToken, env) {
  const createdAt = new Date(contact.createdAt);
  const now = new Date();
  const daysSinceCreated = Math.floor((now - createdAt) / (1000 * 60 * 60 * 24));

  // Determine which follow-up day to send today
  const targetDay = SEQUENCE_DAYS.find((d) => d === daysSinceCreated);

  if (targetDay === undefined) {
    // Not a send day
    return "skipped";
  }

  // Respect saved stop state and confirm Gmail replies before any follow-up.
  if(contact.repliedAt||contact.bookedAt)return 'skipped';
  const reply=await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=1&q='+encodeURIComponent(`from:${contact.email} after:${Math.floor(createdAt.getTime()/1000)}`),{headers:{Authorization:'Bearer '+accessToken}});
  if(!reply.ok)throw Error('Reply detection unavailable; follow-up held');
  if((await reply.json()).messages?.length){await updateContactStatus(contact,'replied','replied',accessToken,env);await sheetsUpdate(env.GOOGLE_SHEETS_ID,`Contacts!L${contact.rowIndex}`,[[now.toISOString()]],accessToken);return 'stopped';}
  // Check if we already sent this day
  const alreadySent = await checkAlreadySent(contact.contactId, targetDay, env, accessToken);
  if (alreadySent) return "skipped";

  // Build and send email
  const emailHtml = buildFollowUpEmail(contact, targetDay, contactURL);
  const subject = getFollowUpSubject(contact, targetDay);

  const emailResult = await durableSend(
    {
      key: `followup:${contact.contactId}:${targetDay}`,
      contactId: contact.contactId,
      to: contact.email,
      toName: contact.name,
      subject,
      html: emailHtml,
    },
    accessToken,
    env
  );

  // Log the send
  await logSequenceEvent(contact.contactId, targetDay, "sent", emailResult.messageId, env, accessToken);

  // Update contact: increment emails_sent, update last_email_sent_at
  await updateContactEmailCount(contact, accessToken, env);

  // If this was the final email (day 9), mark sequence complete
  if (targetDay === 9) {
    await updateContactStatus(contact, "completed", "sequence_ended", accessToken, env);
  }

  return "sent";
}

// ────────────────────────────────────────────────────────────────────────────
// GOOGLE SHEETS — READ CONTACTS
// ────────────────────────────────────────────────────────────────────────────

async function getActiveContacts(env, accessToken) {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${env.GOOGLE_SHEETS_ID}/values/Contacts!A2:N`;

  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (!res.ok) {
    throw new Error(`Failed to read Contacts sheet: ${await res.text()}`);
  }

  const data = await res.json();
  const rows = data.values || [];

  return rows
    .map((row, index) => ({
      rowIndex: index + 2, // 1-based, offset for header row
      contactId: row[0],
      name: row[1],
      email: row[2],
      company: row[3],
      website: row[4],
      overallScore: row[5],
      insights: safeParseJSON(row[6], []),
      createdAt: row[7],
      sequenceStatus: row[8],
      stoppedReason: row[9],
      bookedAt: row[10],
      repliedAt: row[11],
      emailsSent: parseInt(row[12] || "0", 10),
      lastEmailSentAt: row[13],
    }))
    .filter((c) => c.sequenceStatus === "active" && c.email);
}

async function checkAlreadySent(contactId, day, env, accessToken) {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${env.GOOGLE_SHEETS_ID}/values/SequenceLog!A2:F`;

  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (!res.ok) throw Error('Sequence log unavailable; follow-up held to avoid duplicates');

  const data = await res.json();
  const rows = data.values || [];

  return rows.some(
    (row) =>
      row[1] === contactId &&
      parseInt(row[2], 10) === day &&
      row[3] === "sent"
  );
}

// ────────────────────────────────────────────────────────────────────────────
// GOOGLE SHEETS — UPDATES
// ────────────────────────────────────────────────────────────────────────────

async function updateContactEmailCount(contact, accessToken, env) {
  const newCount = contact.emailsSent + 1;
  const now = new Date().toISOString();

  // Update columns M (emailsSent) and N (lastEmailSentAt) — cols 13 and 14
  await sheetsUpdate(
    env.GOOGLE_SHEETS_ID,
    `Contacts!M${contact.rowIndex}:N${contact.rowIndex}`,
    [[newCount, now]],
    accessToken
  );
}

async function updateContactStatus(contact, status, reason, accessToken, env) {
  const now = new Date().toISOString();

  // Column I = sequenceStatus (col 9), J = stoppedReason (col 10)
  await sheetsUpdate(
    env.GOOGLE_SHEETS_ID,
    `Contacts!I${contact.rowIndex}:J${contact.rowIndex}`,
    [[status, reason]],
    accessToken
  );

  // Also log the stop event
  await logSequenceEvent(contact.contactId, null, `stopped:${reason}`, null, env, accessToken);
}

async function sheetsUpdate(spreadsheetId, range, values, accessToken) {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(range)}?valueInputOption=RAW`;

  const res = await fetch(url, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ values }),
  });

  if (!res.ok) {
    throw new Error(`Sheets update failed: ${await res.text()}`);
  }
}

async function sheetsAppend(spreadsheetId, range, values, accessToken) {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(range)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`;

  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ values }),
  });

  if (!res.ok) {
    throw new Error(`Sheets append failed: ${await res.text()}`);
  }
}

// ────────────────────────────────────────────────────────────────────────────
// SEQUENCE LOG
// ────────────────────────────────────────────────────────────────────────────

async function logSequenceEvent(contactId, day, status, messageId, env, accessToken) {
  const now = new Date().toISOString();
  const logRow = [
    `LOG-${Date.now()}`,
    contactId,
    day !== null ? day : "",
    status,
    messageId || "",
    now,
  ];
  await sheetsAppend(env.GOOGLE_SHEETS_ID, "SequenceLog!A:F", [logRow], accessToken);
}

// ────────────────────────────────────────────────────────────────────────────
// GMAIL
// ────────────────────────────────────────────────────────────────────────────

async function getGmailAccessToken(env) {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: env.GOOGLE_REFRESH_TOKEN_V2 || env.GOOGLE_REFRESH_TOKEN,
      grant_type: "refresh_token",
    }),
  });

  const data = await res.json();
  if (!data.access_token) {
    throw new Error(`Gmail OAuth failed: HTTP ${res.status}`);
  }
  return data.access_token;
}

function getFollowUpSubject(contact, day) {
  const company = e(contact.company || "your business");
  const subjects = {
    1: `We work with one company per industry, per region - one spot open`,
    2: `The biggest mistake companies make with AI search strategy`,
    3: `Your industry + your region - here's what I'm seeing`,
    4: `How long does AI visibility actually take to show results?`,
    9: `Last chance - closing your spot after today`,
  };
  return subjects[day] || `Following up on your AI Visibility Report`;
}

function buildFollowUpEmail(contact, day, contactLink) {
  const firstName = e(contact.name.split(" ")[0]);
  const company = e(contact.company || "your business");
  const topInsight = contact.insights?.[0] || `${company} has gaps in how AI tools discover and recommend your business.`;

  const bodies = {
    1: `<p>Hi ${firstName} —</p>
<p>Something I want to be upfront about: we only work with one company per industry, per region. It keeps our focus sharp and makes sure we're not helping your competitors at the same time we're helping you.</p>
<p>Right now, we have one spot open in your space. I can't hold it indefinitely, but I wanted to give you first right of refusal before we move on.</p>
<p>If that's interesting to you, <a href="${contactLink}" style="color:#16a34a;font-weight:600;">Contact CenterNorth</a> and see if it's a fit.</p>
<p>John</p>`,

    2: `<p>Hi ${firstName} —</p>
<p>The biggest mistake I see companies make with AI search strategy: treating it like SEO.</p>
<p>SEO is about ranking. AI visibility is about being recommended — by name, in context, when someone is already ready to buy. The tactics are completely different, and companies that copy their SEO playbook into AI almost always get it wrong.</p>
<p>Your report flagged a few of these exact patterns for ${company}. <a href="${contactLink}" style="color:#16a34a;font-weight:600;">Contact CenterNorth to discuss your findings.</a></p>
<p>John</p>`,

    3: `<p>Hi ${firstName} —</p>
<p>I spend a lot of time looking at how AI tools recommend businesses across different industries and regions. What I'm seeing in your space right now: a small number of companies are pulling ahead fast, and the gap is widening.</p>
<p>It's not about budget. It's about a handful of specific signals that AI models look for when deciding who to recommend.</p>
<p>${company}'s report shows exactly where you stand. <a href="${contactLink}" style="color:#16a34a;font-weight:600;">Let's talk about what it would take to be in that top group.</a></p>
<p>John</p>`,

    4: `<p>Hi ${firstName} —</p>
<p>One question I get a lot: how long does this actually take to work?</p>
<p>Honest answer: the technical fixes — llms.txt, schema, robots.txt — can be live within a week. AI models start picking them up within 30 days. Meaningful recommendation share movement typically shows up in the 60–90 day window.</p>
<p>The companies seeing the best results started 60–90 days ago. The best time to start is now. <a href="${contactLink}" style="color:#16a34a;font-weight:600;">Contact CenterNorth when you are ready.</a></p>
<p>John</p>`,

    9: `<p>Hi ${firstName} —</p>
<p>I'm closing out your file today — I don't want to keep showing up in your inbox uninvited.</p>
<p>If the timing ever gets right for ${company}, you know where to find me. The spot in your industry and region won't stay open forever, but I'll always make time for a conversation.</p>
<p>Wishing you the best,<br><strong>John Marino</strong><br>CenterNorth Technologies<br><a href="https://centernorthtech.com" style="color:#16a34a;font-size:13px;">centernorthtech.com</a></p>`,
  };

  const bodyContent = bodies[day] || `<p>Hi ${firstName},</p><p>Just following up on your AI Visibility Report. <a href="${contactLink}">Contact CenterNorth</a> when you're ready.</p><p>John</p>`;

  return brandedEmail('CenterNorth Technologies', bodyContent);
}

// ────────────────────────────────────────────────────────────────────────────
// AUTHENTICATED REPLY — STOP SEQUENCE
// ────────────────────────────────────────────────────────────────────────────
// This endpoint is called by:
//   - Gmail watch / Zapier (reply detected)
//
// POST body: { contactId, reason: "replied", timestamp? }

export const stopSequenceHandler = {
  async fetch(request, env) {
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });

    const authHeader = request.headers.get("X-Worker-Secret");
    if (!env.WORKER_SECRET || authHeader !== env.WORKER_SECRET) return new Response("Unauthorized", { status: 401 });

    const { contactId, reason, email } = await readJSON(request);

    if(reason!=='replied')return new Response('Only reply events are supported',{status:400});
    if (!contactId && !email) {
      return new Response("contactId or email required", { status: 400 });
    }

    const accessToken = await getGmailAccessToken(env);
    const contacts = await getActiveContacts(env, accessToken);

    const contact = contacts.find(
      (c) => c.contactId === contactId || c.email === email
    );

    if (!contact) {
      return Response.json({ success: false, message: "Contact not found or already inactive" });
    }

    const status = "replied";
    await updateContactStatus(contact, status, reason, accessToken, env);

    // Update booked_at or replied_at column
    const now = new Date().toISOString();
    const col = `L${contact.rowIndex}`;
    await sheetsUpdate(env.GOOGLE_SHEETS_ID, `Contacts!${col}`, [[now]], accessToken);

    return Response.json({ success: true, contactId: contact.contactId, status });
  },
};

// ────────────────────────────────────────────────────────────────────────────
// UTILS
// ────────────────────────────────────────────────────────────────────────────

function safeParseJSON(str, fallback) {
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}