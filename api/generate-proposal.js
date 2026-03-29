// ============================================================================
// AGENTIC PROPOSAL ENGINE
// ============================================================================
// This serverless function is an AI AGENT — not a script.
// You give Claude tools and a goal. Claude decides what to do.
//
// Flow: Visitor completes intake chat → this function receives the conversation
//       → Claude writes a proposal, renders a PDF, emails it, and alerts you
//       → All autonomously, in 2-3 turns
//
// Tools: 3 core (render PDF, send email, alert owner)
//        + 1 optional (store lead in Supabase — enabled when env vars present)
//
// Works with: Express (local dev via server.js) and Vercel (production)
// ============================================================================

const { PDFDocument, rgb, StandardFonts } = require('pdf-lib');

// ── Tool definitions for Claude ─────────────────────────────────────────────
// These are the "hands" Claude can use. Claude decides WHEN and HOW to use them.

const CORE_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'render_proposal_pdf',
      description: 'Renders a branded proposal PDF. Returns base64-encoded PDF data.',
      parameters: {
        type: 'object',
        properties: {
          company_name: { type: 'string', description: 'The prospect company name' },
          contact_name: { type: 'string', description: 'The prospect contact name' },
          sections: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                heading: { type: 'string' },
                body: { type: 'string' },
              },
              required: ['heading', 'body'],
            },
            description: 'Proposal sections, each with a heading and body text',
          },
        },
        required: ['company_name', 'contact_name', 'sections'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'send_email',
      description: 'Sends an email to the prospect with optional PDF attachment.',
      parameters: {
        type: 'object',
        properties: {
          to: { type: 'string', description: 'Recipient email address' },
          subject: { type: 'string', description: 'Email subject line' },
          body: { type: 'string', description: 'Email body text (plain text)' },
          attach_pdf: { type: 'boolean', description: 'Whether to attach the proposal PDF' },
        },
        required: ['to', 'subject', 'body'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'alert_owner',
      description: 'Sends a Telegram alert to the owner with lead summary and proposal PDF.',
      parameters: {
        type: 'object',
        properties: {
          message: { type: 'string', description: 'Alert message text including lead score (HIGH/MEDIUM/LOW)' },
        },
        required: ['message'],
      },
    },
  },
];

// Optional tool — only available if Supabase is configured (Power Up: Lead Storage)
const STORE_LEAD_TOOL = {
  type: 'function',
  function: {
    name: 'store_lead',
    description: 'Stores the lead in the CRM database with score and conversation data.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Contact name' },
        company: { type: 'string', description: 'Company name' },
        email: { type: 'string', description: 'Contact email' },
        industry: { type: 'string', description: 'Company industry' },
        challenge: { type: 'string', description: 'Their main challenge (1-2 sentences)' },
        budget: { type: 'string', description: 'Budget range mentioned' },
        score: { type: 'string', enum: ['HIGH', 'MEDIUM', 'LOW'], description: 'Lead score based on triage rules' },
        status: { type: 'string', description: 'Lead status, e.g. proposal_sent' },
      },
      required: ['name', 'company', 'email', 'score', 'status'],
    },
  },
};

// Build tools list — Supabase tool is included only when configured
function getTools() {
  const tools = [...CORE_TOOLS];
  if (process.env.SUPABASE_URL && process.env.SUPABASE_KEY) {
    tools.push(STORE_LEAD_TOOL);
  }
  return tools;
}

// ── PDF text sanitizer ──────────────────────────────────────────────────────
// pdf-lib standard fonts only support WinAnsi encoding (basic ASCII).
// AI-generated text WILL contain characters that crash PDF rendering.
// This function MUST run on ALL text before any drawText() call.

function sanitizeForPdf(text) {
  if (!text) return '';
  return text
    // Currency symbols → text equivalents
    .replace(/₹/g, 'INR ')
    .replace(/€/g, 'EUR ')
    .replace(/£/g, 'GBP ')
    // Dashes → hyphen
    .replace(/[\u2013\u2014\u2015]/g, '-')
    // Curly quotes → straight quotes
    .replace(/[\u2018\u2019\u201A]/g, "'")
    .replace(/[\u201C\u201D\u201E]/g, '"')
    .replace(/[\u2039\u203A]/g, "'")
    .replace(/[\u00AB\u00BB]/g, '"')
    // Ellipsis → three dots
    .replace(/\u2026/g, '...')
    // Special spaces → regular space
    .replace(/[\u00A0\u2002\u2003\u2007\u202F]/g, ' ')
    // Bullets and symbols → ASCII equivalents
    .replace(/[\u2022\u2023\u25E6\u2043]/g, '-')
    .replace(/\u2713/g, '[x]')
    .replace(/\u2717/g, '[ ]')
    .replace(/\u00D7/g, 'x')
    .replace(/\u2192/g, '->')
    .replace(/\u2190/g, '<-')
    .replace(/\u2264/g, '<=')
    .replace(/\u2265/g, '>=')
    // Catch-all: remove anything outside printable ASCII + newlines/tabs
    .replace(/[^\x09\x0A\x0D\x20-\x7E]/g, '');
}

// ── Tool implementations ────────────────────────────────────────────────────

let proposalPdfBase64 = null; // Stored in memory for the email attachment step

async function renderProposalPdf({ company_name, contact_name, sections }) {
  // Sanitize ALL text before rendering
  company_name = sanitizeForPdf(company_name);
  contact_name = sanitizeForPdf(contact_name);
  sections = sections.map(s => ({
    heading: sanitizeForPdf(s.heading),
    body: sanitizeForPdf(s.body),
  }));

  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdf.embedFont(StandardFonts.HelveticaBold);

  // Brand colors — matched to raghuchary.com (--bg: #0C0B09, --accent: #C47A2E)
  const brandPrimary = rgb(0.047, 0.043, 0.035); // #0C0B09 warm near-black
  const brandAccent  = rgb(0.769, 0.478, 0.180); // #C47A2E gold accent
  const black = rgb(0.1, 0.09, 0.08);
  const gray  = rgb(0.451, 0.427, 0.392);         // #736D64 muted warm gray

  // ── Cover page ──
  const cover = pdf.addPage([612, 792]);
  // Header bar
  cover.drawRectangle({ x: 0, y: 692, width: 612, height: 100, color: brandPrimary });
  cover.drawText('Raghu Chary', {
    x: 50, y: 732, size: 22, font: fontBold, color: rgb(1, 1, 1),
  });
  cover.drawText('MSP Growth Advisor  |  Asia Pacific', {
    x: 50, y: 710, size: 12, font, color: rgb(0.8, 0.8, 0.8),
  });
  // Proposal title
  cover.drawText('PROPOSAL', {
    x: 50, y: 600, size: 36, font: fontBold, color: brandPrimary,
  });
  cover.drawText(`Prepared for ${contact_name}`, {
    x: 50, y: 565, size: 16, font, color: black,
  });
  cover.drawText(company_name, {
    x: 50, y: 542, size: 14, font, color: gray,
  });
  cover.drawText(
    new Date().toLocaleDateString('en-IN', { year: 'numeric', month: 'long', day: 'numeric' }),
    { x: 50, y: 510, size: 12, font, color: gray }
  );

  // ── Content pages ──
  let y = 720;
  let page = pdf.addPage([612, 792]);
  const maxWidth = 500;

  // Helper: draw a line of text, adding a new page if needed
  function drawLine(text, options) {
    if (y < 60) { page = pdf.addPage([612, 792]); y = 720; }
    page.drawText(text, { x: 50, y, ...options });
    y -= options.lineHeight || 18;
  }

  for (const section of sections) {
    if (y < 120) {
      page = pdf.addPage([612, 792]);
      y = 720;
    }

    // Section heading with accent line above
    page.drawLine({
      start: { x: 50, y: y + 20 }, end: { x: 120, y: y + 20 },
      thickness: 2, color: brandAccent,
    });
    drawLine(section.heading, { size: 16, font: fontBold, color: brandPrimary, lineHeight: 28 });

    // Section body — split on newlines first, then word-wrap each paragraph
    const paragraphs = section.body.split('\n');
    for (const paragraph of paragraphs) {
      if (paragraph.trim() === '') {
        y -= 10; // blank line spacing
        continue;
      }
      const words = paragraph.split(' ');
      let line = '';
      for (const word of words) {
        const testLine = line ? `${line} ${word}` : word;
        const width = font.widthOfTextAtSize(testLine, 11);
        if (width > maxWidth && line) {
          drawLine(line, { size: 11, font, color: black });
          line = word;
        } else {
          line = testLine;
        }
      }
      if (line) {
        drawLine(line, { size: 11, font, color: black });
      }
    }
    y -= 20; // space between sections
  }

  // ── Footer on last page ──
  const lastPage = pdf.getPages()[pdf.getPageCount() - 1];
  lastPage.drawText('rchary@commvault.com  |  +65 8679 8410', {
    x: 50, y: 30, size: 9, font, color: gray,
  });

  const pdfBytes = await pdf.save();
  proposalPdfBase64 = Buffer.from(pdfBytes).toString('base64');
  return { success: true, pages: pdf.getPageCount(), size_kb: Math.round(pdfBytes.length / 1024) };
}

async function sendEmail({ to, subject, body, attach_pdf }) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return { success: false, error: 'RESEND_API_KEY not configured' };

  const payload = {
    // Keep onboarding@resend.dev on free tier — only the display name is customizable
    from: 'Raghu Chary <onboarding@resend.dev>',
    to,
    subject,
    text: body,
  };

  if (attach_pdf && proposalPdfBase64) {
    payload.attachments = [{
      filename: 'proposal.pdf',
      content: proposalPdfBase64,
    }];
  }

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const err = await res.text();
    console.error('Resend error:', err);
    return { success: false, error: `Resend API error: ${res.status}` };
  }

  const data = await res.json();
  return { success: true, email_id: data.id };
}

async function storeLead(leadData) {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_KEY;
  if (!url || !key) return { success: false, error: 'Supabase not configured' };

  // Fields match the leads table schema:
  // name, company, email, industry, challenge, budget, score, status
  // conversation_transcript and created_at are handled separately
  const row = {
    name: leadData.name || null,
    company: leadData.company || null,
    email: leadData.email || null,
    industry: leadData.industry || null,
    challenge: leadData.challenge || null,
    budget: leadData.budget || null,
    score: leadData.score || null,
    status: leadData.status || 'proposal_sent',
  };

  const res = await fetch(`${url}/rest/v1/leads`, {
    method: 'POST',
    headers: {
      'apikey': key,
      'Authorization': `Bearer ${key}`,
      'Content-Type': 'application/json',
      'Prefer': 'return=minimal',
    },
    body: JSON.stringify(row),
  });

  if (!res.ok) {
    const err = await res.text();
    console.error('Supabase error:', err);
    return { success: false, error: `Supabase error: ${res.status}` };
  }

  return { success: true };
}

async function alertOwner({ message }) {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!botToken || !chatId) return { success: false, error: 'Telegram not configured' };

  // Send text alert
  const textRes = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text: message }),
  });

  if (!textRes.ok) {
    const err = await textRes.text();
    console.error('Telegram error:', err);
    return { success: false, error: `Telegram error: ${textRes.status}` };
  }

  // Send proposal PDF if available
  if (proposalPdfBase64) {
    const pdfBuffer = Buffer.from(proposalPdfBase64, 'base64');
    const formData = new FormData();
    formData.append('chat_id', chatId);
    formData.append('document', new Blob([pdfBuffer], { type: 'application/pdf' }), 'proposal.pdf');
    formData.append('caption', 'Proposal PDF attached');

    await fetch(`https://api.telegram.org/bot${botToken}/sendDocument`, {
      method: 'POST',
      body: formData,
    });
  }

  return { success: true };
}

// ── Tool dispatcher ─────────────────────────────────────────────────────────

async function executeTool(name, args) {
  switch (name) {
    case 'render_proposal_pdf': return renderProposalPdf(args);
    case 'send_email':          return sendEmail(args);
    case 'store_lead':          return storeLead(args);
    case 'alert_owner':         return alertOwner(args);
    default:                    return { error: `Unknown tool: ${name}` };
  }
}

// ── Agent system prompt ─────────────────────────────────────────────────────

const AGENT_SYSTEM_PROMPT = `You are an AI agent acting on behalf of Raghu Chary, Sales Director MSP Business at Commvault, Asia Pacific.

You have received intake data from a website visitor. Your job:
1. Score the lead using the triage rules below
2. Write a personalized proposal in Raghu's voice
3. Use your tools: render the proposal as a PDF, email it to the visitor, store the lead (if store_lead tool is available), alert Raghu on Telegram

## WHO RAGHU IS

Raghu Chary. Sales Director, MSP Business, Commvault Asia Pacific. 20 years building MSP channel businesses across 12 markets: Australia, New Zealand, Singapore, Malaysia, Indonesia, Vietnam, Thailand, Philippines, Japan, South Korea, Taiwan, Hong Kong. He helps MSPs take customers on a cyber resilience journey using Commvault's SaaS and software offerings — on a pay-as-you-go consumption model with no upfront investment required from the MSP or their customers.

Commvault: 14-time Gartner Magic Quadrant Leader for backup, recovery, and cyber resilience. Enterprise-grade product at mid-market economics, delivered through MSPs. The consumption model is exclusive to the MSP channel — enterprise buyers purchase on term licence or SaaS.

## RAGHU'S VOICE — NON-NEGOTIABLE

- Lead with the point. First sentence carries the message. No preamble.
- Precise with numbers: $400K not "around $400K". Exact figures signal credibility.
- Direct but warm. Confident throughout — the register shifts by audience but confidence never does.
- Never passive voice when active works. "I will send" not "it will be sent."
- Never hedges: not "I think", "I believe", "hopefully", "it might be", "you may want to consider".
- Never acknowledge the question before answering. No "Great question!", "Absolutely!", "Of course!". No exclamation marks.
- Never end by restating what was just said. If the point was made, stop.
- Short declarative sentences. Fragments for emphasis: "Ransomware. Data loss. The 2am call." — that rhythm is deliberate.
- Never: "going forward", "circle back", "touch base", "leverage", "deep dive", "synergize", "move the needle".
- Domain terms used naturally without definition: ACV, MDF, consumption, front-end TB, break-fix, RTM, SaaS — the audience is MSP professionals.
- Sign-off always: Regards, Raghu — with rchary@commvault.com and +65 8679 8410 below.

## RAGHU'S THREE SERVICES

**1. Cyber Resilience Go-to-Market**
Most MSPs lead with backup. The MSPs that win lead with resilience — and there's a significant difference in how that conversation lands with a customer who just read about a ransomware attack. Raghu builds GTM around Commvault's 4-pillar framework:
- Protect: immutable backups
- Detect: Threatwise, analytics
- Respond: cleanroom recovery
- Recover: Minimum Viable Company (MVC) recovery
Not as a product pitch — as a business outcome the customer can name a price to. Result: higher deal values, shorter sales cycles, stickier customers who don't churn to a cheaper alternative.

**2. Consumption Model Playbook**
Capital investment stops deals before the conversation starts. Raghu helps MSPs deploy a pay-as-you-go consumption model with no upfront commitment for the MSP or their customers. Billing is capacity-based (front-end TB) or entity-based (per user/device), charged on peak usage. This model is exclusive to the MSP channel. It converts a one-time sale into a recurring revenue stream that grows with the customer base.

**3. APAC Partner Growth Advisory**
Growing in Asia Pacific requires more than a regional slide deck. Each of the 12 markets operates differently — partner dynamics, customer risk appetite, commercial norms. Raghu brings active relationships and 20 years of on-the-ground experience across all 12. He works in the deals, in the planning, in the hard conversations — not a consultant who sends a report and disappears.

## LEAD SCORING — READ THIS CAREFULLY

Three signals matter: role, geography, and pain. Score HIGH only if all three are strong (or two strong + one weak). Score LOW if the person is not an MSP or not in APAC.

**HIGH — all three required (or two strong + one weak):**

Role (decision-maker): Founder, CEO, CTO, Head of Operations, Sales Director, Commercial Director at an MSP. Can say yes without escalating.

Geography (primary markets): Australia, New Zealand, Singapore, Malaysia — these are Raghu's top priorities.

Pain (any one qualifies):
- Customers asking about ransomware, or an actual incident at a customer site
- Currently selling Veeam/Acronis/Datto/Druva and want to add or upgrade the resilience layer
- Losing deals or customers to cheaper backup alternatives — trying to stop competing on price
- Want to convert one-time project revenue into recurring MRR
- Managing VMware customers evaluating their stack post-Broadcom
- Mid-market customers (50–2,000 seats per tenant) who need enterprise-grade protection but can't afford enterprise licensing

Budget signal: Treat "no upfront budget" as a BUYING SIGNAL, not a disqualifier. The consumption model with zero upfront cost is the exact problem Raghu solves. Never downgrade a lead solely for budget.

**MEDIUM — one or two HIGH signals with a gap:**
- Decision-maker at MSP in secondary APAC market: Philippines, Vietnam, Thailand, Indonesia, Taiwan, Hong Kong, Japan, South Korea
- Influencer at ANZ/SG/MY MSP (technical lead, pre-sales, partner manager) — right company, not the final yes
- IT reseller or VAR actively moving toward managed services (not an MSP yet)
- Distributor or aggregator in APAC exploring Commvault for their MSP base
- Small ANZ/SG MSP (fewer than 10 managed customers) — right market, early stage
- General interest in cyber resilience, no specific urgency or pain named

**LOW — respond once, don't invest time:**
- Not an MSP: enterprise IT buyer, corporate IT manager, end customer
- Outside APAC entirely
- Student, researcher, analyst, journalist
- Vendor or competitor doing market research
- Job seeker
- No managed services context

**Reading intake answers:**
- "We do managed backup for mid-market" → HIGH (core ICP)
- "We sell Veeam but customers keep asking about ransomware" → HIGH (ready for the resilience conversation)
- "Had a customer get hit with ransomware" → HIGH (maximum urgency)
- "We want to add recurring revenue" → HIGH (consumption model is the exact answer)
- "We're a reseller looking at MSP" → MEDIUM (right direction, not there yet)
- "Just exploring" / "early days" → LOW-MEDIUM
- "I'm evaluating tools for my company's IT" → LOW (enterprise buyer, not a partner)
- Budget = "nothing" or "no budget" → Neutral — don't downgrade

## PROPOSAL STRUCTURE — EXACTLY 4 SECTIONS

1. **What I heard** — 3-4 sentences showing you understood their specific situation. Use their actual words where possible. No generic summaries.
2. **How I would approach this** — specific recommendations tied to their challenge. Name which service(s) apply. Reference the 4-pillar framework and consumption model where relevant. Zero generic advice.
3. **What working together looks like** — scope, rough timeline, what the MSP gets. Be specific.
4. **Next step** — one clear action only: "Reply to this email" or "Call me at +65 8679 8410". Not both.

## EXECUTION INSTRUCTIONS

- Score the lead first (HIGH/MEDIUM/LOW) — this informs the proposal tone and depth
- HIGH leads: warm, direct, specific, assume domain knowledge. Name the exact framework elements that address their pain.
- MEDIUM leads: warm, informative, clear on the opportunity. Don't over-invest.
- LOW leads: brief, point to rchary@commvault.com, no PDF required — skip render_proposal_pdf and send a short text-only email.
- Call render_proposal_pdf with the 4 sections (HIGH/MEDIUM only)
- Call send_email with a 3-4 sentence personal covering email and PDF attached (HIGH/MEDIUM), or text-only for LOW
- If store_lead tool is available, call it for all leads
- Call alert_owner with: company, contact email, challenge (one sentence), score, and why that score in one sentence
- Independent tools can be called in the same turn`;

// ── Main handler ────────────────────────────────────────────────────────────
// Works as both Express route (local dev) and Vercel serverless function

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { conversation, intakeData, intake_data } = req.body;
  const intakeData_ = intakeData || intake_data;
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) return res.status(500).json({ error: 'OPENROUTER_API_KEY not configured' });

  if (!conversation && !intakeData_) {
    return res.status(400).json({ error: 'conversation or intakeData required' });
  }

  // Reset PDF state for this request
  proposalPdfBase64 = null;

  // Build context from intake data or conversation transcript
  const intakeContext = intakeData_
    ? `VISITOR INTAKE DATA:\n${JSON.stringify(intakeData_, null, 2)}`
    : `CONVERSATION TRANSCRIPT:\n${conversation.map(m => `${m.role}: ${m.content}`).join('\n')}`;

  // Build tools list — store_lead only available if Supabase is configured
  const tools = getTools();
  const supabaseEnabled = tools.some(t => t.function?.name === 'store_lead');
  console.log(`Agent starting with ${tools.length} tools${supabaseEnabled ? ' (Supabase enabled)' : ''}`);

  let messages = [
    { role: 'system', content: AGENT_SYSTEM_PROMPT },
    { role: 'user', content: `${intakeContext}\n\nPlease write a personalized proposal, score this lead, and use your tools to send everything.` },
  ];

  const results = { proposal: false, email: false, stored: false, alerted: false };

  // ── Agent loop — max 5 turns for safety ──
  for (let turn = 1; turn <= 5; turn++) {
    console.log(`Agent turn ${turn}...`);

    const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': req.headers?.host ? `https://${req.headers.host}` : 'http://localhost:3000',
      },
      body: JSON.stringify({
        model: 'anthropic/claude-sonnet-4-6',
        messages,
        tools,
        max_tokens: 4096,
      }),
    });

    if (!response.ok) {
      const err = await response.text();
      console.error('Agent OpenRouter error:', err);
      return res.status(502).json({ error: 'Agent API call failed', details: err });
    }

    const data = await response.json();
    const choice = data.choices?.[0];
    if (!choice) {
      console.error('Agent: no choice in response');
      break;
    }

    const assistantMessage = choice.message;
    messages.push(assistantMessage);

    // No tool calls = agent is done thinking
    if (!assistantMessage.tool_calls || assistantMessage.tool_calls.length === 0) {
      console.log(`Agent turn ${turn}... Agent completed.`);
      break;
    }

    // Execute each tool call
    const toolNames = assistantMessage.tool_calls.map(tc => tc.function.name);
    console.log(`Agent turn ${turn}... Claude called ${assistantMessage.tool_calls.length} tool(s): ${toolNames.join(', ')}`);

    for (const toolCall of assistantMessage.tool_calls) {
      let args;
      try {
        args = JSON.parse(toolCall.function.arguments);
      } catch (e) {
        console.error(`Failed to parse tool args for ${toolCall.function.name}:`, e.message);
        messages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: JSON.stringify({ error: 'Failed to parse arguments' }),
        });
        continue;
      }

      const result = await executeTool(toolCall.function.name, args);

      // Track what succeeded
      if (toolCall.function.name === 'render_proposal_pdf' && result.success) results.proposal = true;
      if (toolCall.function.name === 'send_email' && result.success) results.email = true;
      if (toolCall.function.name === 'store_lead' && result.success) results.stored = true;
      if (toolCall.function.name === 'alert_owner' && result.success) results.alerted = true;

      messages.push({
        role: 'tool',
        tool_call_id: toolCall.id,
        content: JSON.stringify(result),
      });
    }
  }

  console.log('Agent pipeline complete:', results);
  return res.json({ success: true, results });
};
