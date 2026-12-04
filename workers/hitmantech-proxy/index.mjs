import {readJSON} from '../delivery.mjs';
import {auditAPI,cors,originAllowed,isTrusted,rateLimit} from '../audit-api.mjs';
import {validateContact,digest} from '../delivery.mjs';
export default {
  async fetch(request, env, ctx) {

    const url = new URL(request.url);
    const CORS=cors(request);
    if(request.method==='OPTIONS')return new Response(null,{headers:CORS});
    if(url.pathname!=='/odj-intake'&&!isTrusted(request,env)&&!originAllowed(request))return Response.json({error:'Origin is not allowed'},{status:403,headers:CORS});
    if(Number(request.headers.get('Content-Length')||0)>262144)return new Response('Request too large',{status:413,headers:CORS});
    const upgraded=await auditAPI(request,env,ctx);if(upgraded)return upgraded;
    const AIRTABLE_TOKEN = env.AIRTABLE_ACCESS_TOKEN;
    const AIRTABLE_BASE_ID = "appRkz5SQJldYaIlh";

    function logEvent(level, event, data) {
      const entry = { level, event, timestamp: new Date().toISOString(), ...data };
      console.log(JSON.stringify(entry));
      return entry;
    }

    // ── ROUTE: /dashboard-data ── fetch all client data from Airtable
    if (url.pathname === "/dashboard-data" || url.pathname === "/internal/dashboard-check") {
      if(!isTrusted(request,env))return Response.json({error:'Authorized client access is required'},{status:401,headers:CORS});
      try {
        let clientName = url.searchParams.get("client") || "CenterNorth Technologies";

        async function airtableFetch(table, filterFormula) {
          let tableUrl = `https://api.airtable.com/v0/${AIRTABLE_BASE_ID}/${encodeURIComponent(table)}?pageSize=100`;
          if (filterFormula) {
            tableUrl += `&filterByFormula=${encodeURIComponent(filterFormula)}`;
          }
          const r = await fetch(tableUrl, {
            headers: { "Authorization": `Bearer ${AIRTABLE_TOKEN}` }
          });
          if (!r.ok) {
            const errText = await r.text();
            logEvent("ERROR", "AIRTABLE_FETCH_ERROR", { table, status: r.status, error: errText.substring(0, 300) });
            throw new Error(`Airtable ${table} fetch failed: ${r.status}`);
          }
          const data = await r.json();
          return data.records || [];
        }

        const clients = await airtableFetch("Clients");
        if(url.pathname==="/internal/dashboard-check"){const tables=await Promise.all(['Monthly Scores','Prompt Results','Agent Activity'].map(t=>airtableFetch(t)));return Response.json({success:true,clientRecords:clients.length,clientFieldNames:[...new Set(clients.flatMap(c=>Object.keys(c.fields)))],monthlyScores:tables[0].length,promptResults:tables[1].length,agentActivity:tables[2].length,dataFingerprint:await digest(JSON.stringify([clients,...tables]))},{headers:CORS});}
        const clientRecord = clients.find(r =>
          (r.fields["Name"] || "").toLowerCase() === clientName.toLowerCase()
        );

        if (!clientRecord) {
          return new Response(JSON.stringify({ error: `Client "${clientName}" not found`,  }), { status: 404, headers: CORS });
        }

        const clientId = clientRecord.id;

        function belongsToClient(record) {
          const linked = record.fields["Client"];
          return Array.isArray(linked) && linked.includes(clientId);
        }

        const [allScores, allPrompts, allAgent] = await Promise.all([
          airtableFetch("Monthly Scores"),
          airtableFetch("Prompt Results"),
          airtableFetch("Agent Activity")
        ]);

        const monthlyScores = allScores.filter(belongsToClient);
        const promptResults = allPrompts.filter(belongsToClient);
        const agentActivity = allAgent.filter(belongsToClient);

        monthlyScores.sort((a, b) => new Date(b.fields["Month"] || 0) - new Date(a.fields["Month"] || 0));
        const latestScore = monthlyScores[0] || {};

        agentActivity.sort((a, b) => new Date(b.fields["Month"] || 0) - new Date(a.fields["Month"] || 0));
        const latestAgent = agentActivity[0] || {};

        const result = {
          client: {
            name: clientRecord.fields["Name"],
            website: clientRecord.fields["Website"],
            industry: clientRecord.fields["Industry"]
          },
          monthlyScore: latestScore.fields || {},
          monthlyScoreHistory: monthlyScores.map(r => r.fields),
          promptResults: promptResults.map(r => r.fields),
          agentActivity: latestAgent.fields || {}
        };

        if(url.pathname==="/internal/dashboard-check")return Response.json({success:true,clientRecords:clients.length,monthlyScores:monthlyScores.length,promptResults:promptResults.length,agentActivity:agentActivity.length},{headers:CORS});
        logEvent("INFO", "DASHBOARD_DATA_SUCCESS", { client: clientName });
        return new Response(JSON.stringify(result), { headers: CORS });

      } catch (err) {
        logEvent("ERROR", "DASHBOARD_DATA_FAILED", { message: err.message });
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: CORS });
      }
    }

    // ── ROUTE: /log ── receive and store frontend error logs
    if (url.pathname === "/log") {
      if (request.method !== "POST") {
        return new Response(JSON.stringify({status: "log endpoint alive"}), {headers: CORS});
      }
      try {
        const body = await readJSON(request);
        logEvent("ERROR", "FRONTEND_ERROR", {
          errorType: body.type, attempt: body.attempt, auditUrl: body.url,
          message: body.message, userAgent: body.userAgent, clientTimestamp: body.timestamp
        });
        return new Response(JSON.stringify({logged: true}), {headers: CORS});
      } catch(err) {
        return new Response(JSON.stringify({logged: false}), {headers: CORS});
      }
    }

    // ── ROUTE: /lead ── send lead via email using Web3Forms
    if (url.pathname === "/lead") {
      if (request.method !== "POST") {
        return new Response(JSON.stringify({status: "lead endpoint alive"}), {headers: CORS});
      }
      try {
        const body = await readJSON(request);
        validateContact(body);await rateLimit(request,env,'lead',12);
        const leadKey=await digest(body.email.trim().toLowerCase()+':'+(body.requestId||body.timestamp||Math.floor(Date.now()/3600000)));
        const previous=await env.AUDIT_DB.prepare('SELECT state FROM deliveries WHERE delivery_key=?').bind('lead:'+leadKey).first();
        if(previous&&previous.state!=='failed')return Response.json({success:previous.state==='sent',duplicate:true},{headers:CORS});
        const claim=previous?await env.AUDIT_DB.prepare("UPDATE deliveries SET state='sending' WHERE delivery_key=? AND state='failed' RETURNING delivery_key").bind('lead:'+leadKey).first():await env.AUDIT_DB.prepare("INSERT OR IGNORE INTO deliveries(delivery_key,state,updated_at) VALUES(?,'sending',?) RETURNING delivery_key").bind('lead:'+leadKey,new Date().toISOString()).first();if(!claim)return Response.json({success:true,duplicate:true},{headers:CORS});

        const emailPayload = {
          access_key: env.WEB3FORMS_KEY,
          subject: "New LLM Audit Lead — " + (body.company || "Unknown Company"),
          from_name: "CenterNorth AI Audit Tool",
          to: "jmarino@centernorthtech.com",
          name: body.name || "Unknown",
          email: body.email || "Unknown",
          message:
            "New lead from the AI Visibility Audit tool:\n\n" +
            "Name: " + (body.name || "N/A") + "\n" +
            "Email: " + (body.email || "N/A") + "\n" +
            "Company: " + (body.company || "N/A") + "\n" +
            "Phone: " + (body.phone || "N/A") + "\n" +
            "Timestamp: " + (body.timestamp || new Date().toISOString())
        };

        const emailResponse = await fetch("https://api.web3forms.com/submit", {
          method: "POST",
          headers: {"Content-Type": "application/json"},
          body: JSON.stringify(emailPayload)
        });

        let emailData = await emailResponse.json();
        if(!emailData.success){const fallback=await env.REPORT_COMPLETE.fetch(new Request('https://centernorth-report-complete.jmarino.workers.dev/lead',{method:'POST',headers:{'Content-Type':'application/json','X-Worker-Secret':env.WORKER_SECRET,'Cloudflare-Workers-Version-Overrides':request.headers.get('Cloudflare-Workers-Version-Overrides')||''},body:JSON.stringify({contact:body,leadKey})}));const result=await fallback.json();if(result.success)emailData={success:true};else emailData.message=result.error||emailData.message;}

        await env.AUDIT_DB.prepare('UPDATE deliveries SET state=? WHERE delivery_key=?').bind(emailData.success?'sent':'failed','lead:'+leadKey).run();
        if (emailData.success) {
          logEvent("INFO", "LEAD_EMAIL_SENT", {email: body.email});
          return new Response(JSON.stringify({success: true, message: "Lead captured and email sent"}), {headers: CORS});
        } else {
          logEvent("WARN", "LEAD_EMAIL_FAILED", {email: body.email, error: JSON.stringify(emailData)});
          return new Response(JSON.stringify({success: false, message: emailData.message}), {headers: CORS});
        }

      } catch (err) {
        logEvent("ERROR", "LEAD_ERROR", {message: err.message});
        return new Response(JSON.stringify({error: err.message}), {status: 500, headers: CORS});
      }
    }

    // ── ROUTE: /followup ── trigger follow-up email sequence after report completes
    if (url.pathname === "/followup") {
      if (request.method !== "POST") {
        return new Response(JSON.stringify({status: "followup endpoint alive"}), {headers: CORS});
      }
      try {
        const body = await readJSON(request);

        if(!isTrusted(request,env)){
          const token=body.token||body.report?.id;
          if(!/^[a-f0-9]{64}$/.test(token||''))return Response.json({success:false,error:'A completed private audit report is required'},{status:400,headers:CORS});
          const saved=await env.AUDIT_DB.prepare("SELECT * FROM audit_reports WHERE token=? AND status='complete'").bind(token).first();
          if(!saved)return Response.json({success:false,error:'Completed report not found'},{status:404,headers:CORS});
          body.contact=JSON.parse(saved.contact_json);body.report=JSON.parse(saved.report_json);delete body.report._crawl;
        }
        if (!body.contact?.email || !body.contact?.name || !body.report) {
          logEvent("WARN", "FOLLOWUP_MISSING_FIELDS", {email: body.contact?.email});
          return new Response(
            JSON.stringify({success: false, message: "Missing contact.email, contact.name, or report"}),
            {status: 400, headers: CORS}
          );
        }

        logEvent("INFO", "FOLLOWUP_RECEIVED", {
          email: body.contact.email,
          company: body.contact.company,
          score: body.report.overallScore
        });

        const forwardResponse = await env.REPORT_COMPLETE.fetch(
          new Request("https://centernorth-report-complete.jmarino.workers.dev/", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Worker-Secret": env.WORKER_SECRET,
              "Cloudflare-Workers-Version-Overrides": request.headers.get("Cloudflare-Workers-Version-Overrides")||""
            },
            body: JSON.stringify({
              contact: body.contact,
              report: body.report
            })
          })
        );

        const forwardData = await forwardResponse.json();

        if (forwardData.success) {
          logEvent("INFO", "FOLLOWUP_TRIGGERED", {
            email: body.contact.email,
            contactId: forwardData.contactId
          });
        } else {
          logEvent("WARN", "FOLLOWUP_FORWARD_FAILED", {
            email: body.contact.email,
            error: JSON.stringify(forwardData)
          });
        }

        return new Response(JSON.stringify(forwardData), {headers: CORS});

      } catch (err) {
        logEvent("ERROR", "FOLLOWUP_ERROR", {message: err.message});
        return new Response(JSON.stringify({error: err.message}), {status: 500, headers: CORS});
      }
    }

    // ── ROUTE: /odj-intake ── forward On Demand Jet form submissions to Google Apps Script
    if (url.pathname === "/odj-intake") {
      if (request.method !== "POST") {
        return new Response(JSON.stringify({status: "odj-intake endpoint alive"}), {headers: CORS});
      }
      try {
        const body = await readJSON(request);
        logEvent("INFO", "ODJ_INTAKE_RECEIVED", {email: body.email, departure: body.departure_city, arrival: body.arrival_city});

        const APPS_SCRIPT_URL = env.ODJ_INTAKE_URL;
        if(!APPS_SCRIPT_URL)throw Error('On Demand Jet integration configuration unavailable');

        const scriptResponse = await fetch(APPS_SCRIPT_URL, {
          method: "POST",
          headers: {"Content-Type": "application/json"},
          body: JSON.stringify(body)
        });

        const resultText = await scriptResponse.text();
        let result;
        try {
          result = JSON.parse(resultText);
        } catch(e) {
          result = { status: "success", raw: resultText };
        }

        logEvent("INFO", "ODJ_INTAKE_FORWARDED", {email: body.email, status: result.status});
        return new Response(JSON.stringify(result), {headers: CORS});

      } catch (err) {
        logEvent("ERROR", "ODJ_INTAKE_ERROR", {message: err.message});
        return new Response(JSON.stringify({error: err.message}), {status: 500, headers: CORS});
      }
    }

    if(url.pathname==='/audit'||url.pathname==='/grok')return Response.json({error:'Use /audit/start for a measured, persistent audit'},{status:410,headers:CORS});
    if(request.method==='GET')return Response.json({status:'alive',version:'5.0.0'},{headers:CORS});
    return Response.json({error:'Not found'},{status:404,headers:CORS});
  }
};
