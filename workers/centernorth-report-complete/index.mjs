import {readJSON} from '../delivery.mjs';
import {digest,durableSend,readSheet,writeSheet,acquireContact,validateContact,escapeHTML as e} from '../delivery.mjs';
import {buildDay0Email,brandedEmail} from '../email-brand.mjs';
import {personalize,availableModel} from '../platforms.mjs';
export default {async fetch(request,env){
 if(!env.WORKER_SECRET||request.headers.get('X-Worker-Secret')!==env.WORKER_SECRET)return new Response('Unauthorized',{status:401});
 if(new URL(request.url).pathname==='/health'){try{const token=await getGmailAccessToken(env);const reply=await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=1&q='+encodeURIComponent('from:centernorth-controlled-test@example.invalid'),{headers:{Authorization:'Bearer '+token}});const rows=await readSheet(env,'Contacts!A2:N',token);const logs=await readSheet(env,'SequenceLog!A2:F',token);return Response.json({version:"2.0.0",gmailOAuth:true,credentialVersion:env.GOOGLE_REFRESH_TOKEN_V2?'v2':'legacy',replyReadAccess:reply.ok,replyStatus:reply.status,sheets:true,contactRows:rows.length,activeSequences:rows.filter(r=>r[8]==='active').length,sequenceLogRows:logs.length,model:await availableModel(env,'claude')});}catch(err){return Response.json({error:err.message},{status:503});}}
 if(new URL(request.url).pathname==='/lead'&&request.method==='POST'){try{const b=await readJSON(request),c=validateContact(b.contact),accessToken=await getGmailAccessToken(env);const sent=await durableSend({key:'lead-admin:'+b.leadKey,to:env.ADMIN_EMAIL,toName:'CenterNorth Admin',subject:'New LLM Audit Lead — '+(c.company||'Unknown Company'),html:brandedEmail('New audit registration',`<p>Name: ${e(c.name)}</p><p>Email: ${e(c.email)}</p><p>Company: ${e(c.company)}</p><p>Phone: ${e(c.phone)}</p><p>Report processing has not yet completed. No follow-up sequence has started.</p>`)},accessToken,env);return Response.json({success:true,messageId:sent.messageId});}catch(err){return Response.json({success:false,error:err.message},{status:503});}}
 if(request.method!=='POST')return new Response('Method not allowed',{status:405});
 try{
  const body=await readJSON(request),contact=validateContact(body.contact),report=body.report;if(!report)throw Error('Report required');
  const deliveryKey='day0:'+contact.email+':'+(report.id||await digest(JSON.stringify(report)));
  const accessToken=await getGmailAccessToken(env);
  const release=await acquireContact(contact.email,env);
  let contactId,rowIndex,previousStatus,insights;
  try{
   const rows=await readSheet(env,'Contacts!A2:N',accessToken);
   let index=rows.findIndex(r=>String(r[2]||'').trim().toLowerCase()===contact.email&&r[8]==='active');
   if(index<0)index=rows.findIndex(r=>String(r[2]||'').trim().toLowerCase()===contact.email);
   insights=report.insights?.length===3?report.insights:(await personalize({...report,url:contact.website},contact,env)).insights;
   const now=new Date().toISOString();
   if(index>=0){contactId=rows[index][0];rowIndex=index+2;previousStatus=rows[index][8];await writeSheet(env,`Contacts!B${rowIndex}:G${rowIndex}`,[[contact.name,contact.email,contact.company,contact.website,report.ai?.overall_score??report.overallScore??'',JSON.stringify(insights)]],accessToken);}
   else{const record=await env.AUDIT_DB.prepare("INSERT OR IGNORE INTO contact_records(email,contact_id,state) VALUES(?,?,'new') RETURNING contact_id").bind(contact.email,'CNT-'+crypto.randomUUID()).first();const claimed=await env.AUDIT_DB.prepare("UPDATE contact_records SET state='append_attempted' WHERE email=? AND state='new' RETURNING contact_id").bind(contact.email).first();if(!claimed)throw Error('A previous contact append is awaiting confirmation; no duplicate row was created');contactId=claimed.contact_id;previousStatus='pending';const out=await sheetsAppend(env.GOOGLE_SHEETS_ID,'Contacts!A:N',[[contactId,contact.name,contact.email,contact.company,contact.website,report.ai?.overall_score??report.overallScore??'',JSON.stringify(insights),now,body.test?'test':'pending','','','',0,'']],accessToken);rowIndex=Number(out.updates?.updatedRange?.match(/![A-Z]+(\d+)/)?.[1]);if(!rowIndex)throw Error('Contact row confirmation unavailable');await env.AUDIT_DB.prepare("UPDATE contact_records SET state='confirmed',row_index=? WHERE email=?").bind(rowIndex,contact.email).run();}

  }finally{await release();}
  const emailResult=await durableSend({key:deliveryKey,contactId,to:contact.email,toName:contact.name,subject:`Your AI Visibility & SEO Report for ${contact.company||contact.website} Is Ready`,html:buildDay0Email(contact,report,insights)},accessToken,env);
  const logs=await readSheet(env,'SequenceLog!A2:F',accessToken);
  if(!logs.some(r=>r[1]===contactId&&r[4]===emailResult.messageId))await sheetsAppend(env.GOOGLE_SHEETS_ID,'SequenceLog!A:F',[[`LOG-${crypto.randomUUID()}`,contactId,0,'sent',emailResult.messageId,new Date().toISOString()]],accessToken);
  if(previousStatus==='pending'&&!body.test){await writeSheet(env,`Contacts!H${rowIndex}`,[[new Date().toISOString()]],accessToken);await writeSheet(env,`Contacts!I${rowIndex}:J${rowIndex}`,[['active','']],accessToken);await writeSheet(env,`Contacts!M${rowIndex}:N${rowIndex}`,[[1,new Date().toISOString()]],accessToken);}
  const adminResult=await durableSend({key:'admin:'+deliveryKey,contactId,to:env.ADMIN_EMAIL,toName:'CenterNorth Admin',subject:`[${body.test?'Controlled Test — No Campaign':'Sequence Started'}] ${contact.name} - ${contact.company||contact.email}`,html:buildAdminNotificationEmail(contact,insights,contactId,body.test)},accessToken,env);
  return Response.json({success:true,contactId,emailSent:true,duplicate:!!emailResult.duplicate,adminSent:!!adminResult.messageId,insightsGenerated:insights.length});
 }catch(err){console.error('report-complete',err.message);return Response.json({success:false,error:err.message},{status:503});}
}};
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

// ────────────────────────────────────────────────────────────────────────────
// CLAUDE — INSIGHT GENERATION
// ────────────────────────────────────────────────────────────────────────────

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
    const err = await res.text();
    throw new Error(`Sheets append failed: ${err}`);
  }

  return res.json();
}

// ────────────────────────────────────────────────────────────────────────────
// SEQUENCE LOG
// ────────────────────────────────────────────────────────────────────────────

function buildAdminNotificationEmail(contact, insights, contactId, test=false) {
  contact=Object.fromEntries(Object.entries(contact).map(([k,v])=>[k,e(v)]));insights=insights.map(e);
  return `<!DOCTYPE html>
<html>
<body style="font-family: monospace; font-size: 13px; color: #111; padding: 20px;">
  <h2 style="color: #16a34a;">${test?"Controlled Test — No Campaign":"🟢 New Sequence Started"}</h2>
  <table style="border-collapse: collapse; width: 100%;">
    <tr><td style="padding: 4px 12px 4px 0; color: #666;">Contact ID</td><td><strong>${contactId}</strong></td></tr>
    <tr><td style="padding: 4px 12px 4px 0; color: #666;">Name</td><td>${contact.name}</td></tr>
    <tr><td style="padding: 4px 12px 4px 0; color: #666;">Email</td><td>${contact.email}</td></tr>
    <tr><td style="padding: 4px 12px 4px 0; color: #666;">Company</td><td>${contact.company || "—"}</td></tr>
    <tr><td style="padding: 4px 12px 4px 0; color: #666;">Website</td><td>${contact.website || "—"}</td></tr>
  </table>
  <h3 style="margin-top: 20px;">Generated Insights</h3>
  <ol>
    ${insights.map(i => `<li style="margin-bottom: 8px;">${i}</li>`).join("")}
  </ol>
  <p style="color: #666; font-size: 12px;">${test?"Controlled report email sent. No follow-up campaign was enrolled.":"Day 0 email sent. Follow-ups scheduled: Days 1, 2, 3, 4, 9."}</p>
</body>
</html>`;
}