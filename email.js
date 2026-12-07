/**
 * Banda Night 2027 - Email Receipt System
 * Zero external dependencies (pure Node.js standard library: tls, net, https)
 * 
 * Supports:
 * 1. Resend API (https://resend.com) - recommended, fastest, free 3k emails/mo
 * 2. SendGrid API (https://sendgrid.com)
 * 3. Direct SMTP / Gmail App Password (smtp.gmail.com:465) via native TLS
 * 4. Fallback simulation mode with console logging & database tracking
 */

const https = require('https');
const tls = require('tls');
const net = require('net');

/**
 * Send an email via Resend API
 */
function sendViaResend({ apiKey, from, to, subject, html, text }) {
  return new Promise((resolve, reject) => {
    const fromAddr = from || 'Sigma Lambda Beta <onboarding@resend.dev>';
    const payload = JSON.stringify({
      from: fromAddr,
      to: Array.isArray(to) ? to : [to],
      subject,
      html,
      text: text || '',
    });

    const req = https.request('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
      timeout: 12000,
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve({ success: true, provider: 'resend', id: parsed.id });
          } else {
            reject(new Error(parsed.message || `Resend error HTTP ${res.statusCode}: ${data}`));
          }
        } catch (e) {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve({ success: true, provider: 'resend' });
          } else {
            reject(new Error(`Resend HTTP ${res.statusCode}: ${data}`));
          }
        }
      });
    });

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Resend request timed out after 12s'));
    });
    req.write(payload);
    req.end();
  });
}

/**
 * Parse "Display Name <email@domain.com>" into { fromName, fromEmail }
 */
function parseSenderIdentity(from, fallbackEmail = 'tuties1102@icloud.com') {
  let fromEmail = from || fallbackEmail;
  let fromName = 'Sigma Lambda Beta - Banda Night';

  const matchWithName = fromEmail.match(/^([^<]+)<([^>]+)>$/);
  if (matchWithName) {
    fromName = matchWithName[1].trim() || fromName;
    fromEmail = matchWithName[2].trim();
  } else {
    const emailMatch = fromEmail.match(/<([^>]+)>/);
    if (emailMatch) {
      fromEmail = emailMatch[1].trim();
    }
  }
  fromEmail = fromEmail.trim();

  if (!fromEmail || fromEmail.includes('resend.dev') || fromEmail.includes('example.com') || fromEmail.includes('sigmagamma.org')) {
    fromEmail = fallbackEmail;
  }
  return { fromName, fromEmail };
}

/**
 * Post JSON payload to an email provider HTTPS API
 */
function postEmailJson({ url, headers, payload, provider }) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const req = https.request(url, {
      method: 'POST',
      headers: {
        ...headers,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
      timeout: 12000,
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve({ success: true, provider });
        } else {
          reject(new Error(`${provider} HTTP ${res.statusCode}: ${data}`));
        }
      });
    });

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error(`${provider} request timed out after 12s`));
    });
    req.write(body);
    req.end();
  });
}

/**
 * Send an email via Brevo Transactional API (300 emails/day free)
 */
function sendViaBrevo({ apiKey, from, to, subject, html, text }) {
  const { fromName, fromEmail } = parseSenderIdentity(from);
  return postEmailJson({
    url: 'https://api.brevo.com/v3/smtp/email',
    headers: {
      'api-key': apiKey,
      'accept': 'application/json',
    },
    provider: 'brevo',
    payload: {
      sender: { name: fromName, email: fromEmail },
      to: [{ email: to }],
      replyTo: { email: fromEmail, name: fromName },
      subject,
      htmlContent: html,
      textContent: text || 'Banda Night 2027 Ticket Receipt',
    },
  });
}

/**
 * Send an email via SendGrid API
 */
function sendViaSendgrid({ apiKey, from, to, subject, html, text }) {
  const { fromName, fromEmail } = parseSenderIdentity(from);
  return postEmailJson({
    url: 'https://api.sendgrid.com/v3/mail/send',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
    },
    provider: 'sendgrid',
    payload: {
      personalizations: [{ to: [{ email: to }] }],
      from: { email: fromEmail, name: fromName },
      reply_to: { email: fromEmail, name: fromName },
      subject,
      content: [
        { type: 'text/plain', value: text || 'Banda Night 2027 Ticket Receipt' },
        { type: 'text/html', value: html },
      ],
    },
  });
}

/**
 * Pure Node.js SMTP Client (tls / net)
 * Zero dependencies, supports Gmail (smtp.gmail.com:465) and custom SMTP servers
 */
function sendViaSmtp({ host, port, user, pass, from, to, subject, html, text }) {
  return new Promise((resolve, reject) => {
    const smtpPort = parseInt(port, 10) || 465;
    const isSecure = smtpPort === 465;
    const fromAddress = from || user;

    let socket;
    let step = 0;
    let buffer = '';
    let settled = false;

    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        if (socket) socket.destroy();
        reject(new Error(`SMTP connection timed out connecting to ${host}:${smtpPort}`));
      }
    }, 15000);

    function cleanup() {
      clearTimeout(timeout);
    }

    function sendCmd(cmd) {
      if (socket && !socket.destroyed) {
        socket.write(cmd + '\r\n');
      }
    }

    function handleReply(code, msg) {
      // Step machine:
      // 0: Initial 220 banner -> send EHLO
      if (step === 0 && code === 220) {
        step = 1;
        sendCmd('EHLO localhost');
        return;
      }

      // 1: 250 EHLO response -> send AUTH LOGIN (if credentials provided)
      if (step === 1 && code === 250) {
        if (user && pass) {
          step = 2;
          sendCmd('AUTH LOGIN');
        } else {
          // No auth needed
          step = 5;
          sendCmd(`MAIL FROM:<${fromAddress}>`);
        }
        return;
      }

      // 2: 334 Username prompt -> send base64 username
      if (step === 2 && code === 334) {
        step = 3;
        sendCmd(Buffer.from(user).toString('base64'));
        return;
      }

      // 3: 334 Password prompt -> send base64 password
      if (step === 3 && code === 334) {
        step = 4;
        sendCmd(Buffer.from(pass).toString('base64'));
        return;
      }

      // 4: 235 Authentication successful -> send MAIL FROM
      if (step === 4 && (code === 235 || code === 250)) {
        step = 5;
        sendCmd(`MAIL FROM:<${fromAddress}>`);
        return;
      }

      // 5: 250 MAIL FROM ok -> send RCPT TO
      if (step === 5 && code === 250) {
        step = 6;
        sendCmd(`RCPT TO:<${to}>`);
        return;
      }

      // 6: 250 RCPT TO ok -> send DATA
      if (step === 6 && code === 250) {
        step = 7;
        sendCmd('DATA');
        return;
      }

      // 7: 354 Start mail input -> send email headers & body terminated with \r\n.\r\n
      if (step === 7 && code === 354) {
        step = 8;
        const boundary = '----=_Part_' + Date.now();
        const headers = [
          `From: "Sigma Lambda Beta" <${fromAddress}>`,
          `To: <${to}>`,
          `Subject: ${subject}`,
          `Date: ${new Date().toUTCString()}`,
          `MIME-Version: 1.0`,
          `Content-Type: multipart/alternative; boundary="${boundary}"`,
          '',
          `--${boundary}`,
          'Content-Type: text/plain; charset=UTF-8',
          'Content-Transfer-Encoding: 7bit',
          '',
          text || 'Please view this email in an HTML-compatible client.',
          '',
          `--${boundary}`,
          'Content-Type: text/html; charset=UTF-8',
          'Content-Transfer-Encoding: 7bit',
          '',
          html,
          '',
          `--${boundary}--`,
          '.',
        ].join('\r\n');

        sendCmd(headers);
        return;
      }

      // 8: 250 Message queued -> send QUIT
      if (step === 8 && code === 250) {
        step = 9;
        sendCmd('QUIT');
        cleanup();
        if (!settled) {
          settled = true;
          resolve({ success: true, provider: 'smtp' });
        }
        return;
      }

      // 9: 221 Bye -> close socket
      if (step === 9 && code === 221) {
        if (socket) socket.end();
        return;
      }

      // Any unexpected error code
      if (code >= 400) {
        cleanup();
        if (!settled) {
          settled = true;
          if (socket) socket.destroy();
          reject(new Error(`SMTP error ${code} at step ${step}: ${msg}`));
        }
      }
    }

    try {
      if (isSecure) {
        socket = tls.connect({
          host,
          port: smtpPort,
          rejectUnauthorized: false, // accommodate self-signed certs if any
        });
      } else {
        socket = net.connect({ host, port: smtpPort });
      }

      socket.setEncoding('utf8');

      socket.on('data', (chunk) => {
        buffer += chunk;
        const lines = buffer.split('\r\n');
        buffer = lines.pop(); // keep partial line

        for (const line of lines) {
          if (!line.trim()) continue;
          const codeMatch = line.match(/^(\d{3})([ -])(.*)$/);
          if (codeMatch) {
            const code = parseInt(codeMatch[1], 10);
            const isContinuation = codeMatch[2] === '-';
            const msg = codeMatch[3];
            if (!isContinuation) {
              handleReply(code, msg);
            }
          }
        }
      });

      socket.on('error', (err) => {
        cleanup();
        if (!settled) {
          settled = true;
          reject(new Error(`SMTP socket error: ${err.message}`));
        }
      });

      socket.on('end', () => {
        cleanup();
        if (!settled) {
          settled = true;
          resolve({ success: true, provider: 'smtp' });
        }
      });
    } catch (connectErr) {
      cleanup();
      reject(connectErr);
    }
  });
}

/**
 * Dispatch an email using the active configuration
 */
async function sendEmail({ to, subject, html, text, config = {} }) {
  const rawKey = (
    config.brevoApiKey || config.resendApiKey || config.sendgridApiKey ||
    process.env.BREVO_API_KEY || process.env.RESEND_API_KEY || process.env.SENDGRID_API_KEY || ''
  ).trim();
  const isBrevo = rawKey.startsWith('xkeysib-');
  const isSendGrid = rawKey.startsWith('SG.');
  const isResend = rawKey.startsWith('re_');
  const smtpHost = config.smtpHost || process.env.SMTP_HOST;
  const fromEmail = (config.fromEmail || process.env.FROM_EMAIL || 'tuties1102@icloud.com').trim();

  // 1. Brevo API (Auto-detected if key starts with xkeysib-) — 300/day free
  if (isBrevo || config.brevoApiKey || (!isSendGrid && !isResend && process.env.BREVO_API_KEY)) {
    const key = isBrevo ? rawKey : (config.brevoApiKey || process.env.BREVO_API_KEY);
    return await sendViaBrevo({
      apiKey: key,
      from: fromEmail,
      to,
      subject,
      html,
      text,
    });
  }

  // 2. SendGrid API (Auto-detected if key starts with SG.)
  if (isSendGrid || config.sendgridApiKey || (!isResend && process.env.SENDGRID_API_KEY)) {
    const key = isSendGrid ? rawKey : (config.sendgridApiKey || process.env.SENDGRID_API_KEY);
    return await sendViaSendgrid({
      apiKey: key,
      from: fromEmail,
      to,
      subject,
      html,
      text,
    });
  }

  // 3. Resend API
  if (isResend || (rawKey && !smtpHost)) {
    const key = isResend ? rawKey : (config.resendApiKey || process.env.RESEND_API_KEY);
    const fromAddr = (fromEmail && !fromEmail.includes('@icloud.com') && !fromEmail.includes('@gmail.com'))
      ? fromEmail
      : 'Sigma Lambda Beta <onboarding@resend.dev>';
    return await sendViaResend({
      apiKey: key,
      from: fromAddr,
      to,
      subject,
      html,
      text,
    });
  }

  // 4. SMTP (Gmail or custom server, used only if no API key is provided)
  if (smtpHost && !isBrevo && !isSendGrid && !isResend) {
    const smtpPort = config.smtpPort || process.env.SMTP_PORT || 465;
    const smtpUser = config.smtpUser || process.env.SMTP_USER;
    const smtpPass = config.smtpPass || process.env.SMTP_PASS;

    return await sendViaSmtp({
      host: smtpHost,
      port: smtpPort,
      user: smtpUser,
      pass: smtpPass,
      from: fromEmail || smtpUser,
      to,
      subject,
      html,
      text,
    });
  }

  // 4. Simulation Mode (Logs email receipt, ready for instant setup in Admin)
  console.log(`\n======================================================`);
  console.log(`[EMAIL RECEIPT - SIMULATION MODE]`);
  console.log(`To: ${to}`);
  console.log(`Subject: ${subject}`);
  console.log(`Notice: To deliver live emails to inboxes, add your Resend API Key or Gmail credentials in the Admin Dashboard or environment variables.`);
  console.log(`======================================================\n`);

  return {
    success: true,
    simulated: true,
    message: 'Receipt recorded in simulation mode. Configure SMTP or Resend in Admin Dashboard for live email delivery.',
  };
}

/**
 * Build rich HTML email template matching the Ultraviolet Nocturne event branding.
 * Supports either a single ticket object or an array of tickets in the same order.
 */
function buildReceiptHtml(ticketOrList, config = {}, baseUrl = 'https://banda-night-2026-1.onrender.com') {
  const tickets = Array.isArray(ticketOrList) ? ticketOrList : [ticketOrList];
  const ticket = tickets[0];
  const isMulti = tickets.length > 1;
  const totalAmount = tickets.reduce((sum, t) => sum + (t.price || 0), 0);
  const isPaid = tickets.every(t => t.paymentStatus === 'PAID');
  const isVenmo = ticket.method === 'VENMO' || ticket.paymentMethod === 'venmo';
  const venmoHandle = config.venmoUsername || 'Betas_UCSB';
  const ticketPassUrl = `${baseUrl}/ticket.html?id=${ticket.ticketId}`;

  const paymentStatusHtml = !isPaid
    ? `<span style="display:inline-block; padding:4px 12px; border-radius:999px; background:rgba(250, 204, 21, 0.15); border:1px solid #facc15; color:#facc15; font-size:12px; font-weight:700;">VENMO PENDING ⏳</span>`
    : `<span style="display:inline-block; padding:4px 12px; border-radius:999px; background:rgba(74, 222, 128, 0.15); border:1px solid #4ade80; color:#4ade80; font-size:12px; font-weight:700;">PAID IN FULL ✅</span>`;

  const venmoBoxHtml = (isVenmo && !isPaid) ? `
    <div style="background:rgba(0, 140, 255, 0.12); border:1px solid #38bdf8; border-radius:14px; padding:18px; margin:22px 0; text-align:left;">
      <div style="font-weight:700; color:#ffffff; font-size:14px; margin-bottom:8px;">
        📱 Venmo Payment Confirmation Required:
      </div>
      <div style="color:#bae6fd; font-size:13px; line-height:1.5;">
        Send <strong>$${totalAmount}.00</strong> on Venmo to <strong style="color:#ffffff;">@${venmoHandle}</strong><br>
        Payment Note: <strong style="color:#ffffff; font-family:monospace; background:rgba(0,0,0,0.4); padding:2px 6px; border-radius:4px;">Banda Night - ${isMulti ? `${tickets.length}x - ` : ''}${ticket.ticketId}</strong>
      </div>
      <div style="margin-top:14px;">
        <a href="https://venmo.com/${venmoHandle}?txn=pay&amount=${totalAmount}&note=${encodeURIComponent(`Banda Night - ${isMulti ? `${tickets.length}x - ` : ''}${ticket.ticketId}`)}" target="_blank" style="display:inline-block; background:#008cff; color:#ffffff; font-weight:700; font-size:13px; padding:10px 20px; border-radius:8px; text-decoration:none;">
          Open Venmo to Pay ($${totalAmount}.00)
        </a>
      </div>
    </div>
  ` : '';

  const qrSectionHtml = isPaid ? tickets.map((t, idx) => {
    const payload = JSON.stringify({
      ticketId: t.ticketId,
      event: 'Banda Night 2027 - Sigma Lambda Beta',
      name: t.buyerName,
      tier: t.tier,
      price: t.price,
      issued: t.purchasedAt,
      token: t.securityToken,
    });
    const qrUrl = `https://api.qrserver.com/v1/create-qr-code/?size=350x350&margin=8&data=${encodeURIComponent(payload)}`;
    const passUrl = `${baseUrl}/ticket.html?id=${t.ticketId}`;
    return `
      <!-- QR Code Card ${idx + 1} -->
      <div style="background:#ffffff; border-radius:18px; padding:16px; display:inline-block; margin:10px 6px 16px; box-shadow:0 10px 30px rgba(0,0,0,0.6);">
        ${isMulti ? `<div style="color:#6b21a8; font-weight:800; font-size:12px; margin-bottom:6px; text-transform:uppercase;">Pass ${idx + 1} of ${tickets.length} · ${t.buyerName}</div>` : ''}
        <img src="${qrUrl}" width="220" height="220" alt="Ticket QR Code" style="display:block; margin:0 auto; width:220px; height:220px;" />
        <div style="color:#0f051d; font-family:monospace; font-weight:800; font-size:12px; margin-top:8px; letter-spacing:1px;">
          ${t.ticketId}
        </div>
        ${isMulti ? `<div style="margin-top:8px;"><a href="${passUrl}" target="_blank" style="color:#7e22ce; font-size:12px; font-weight:700; text-decoration:underline;">Open Pass ${idx + 1}</a></div>` : ''}
      </div>
    `;
  }).join('') + `
    <div style="font-size:13px; color:#c084fc; margin-bottom:20px;">
      📱 Show ${isMulti ? 'these QR codes' : 'this QR code'} at the entrance for fast door check-in (${isMulti ? 'one scan per guest' : 'single entry'}).
    </div>
  ` : `
    <!-- QR Code Locked Notice (Venmo Pending) -->
    <div style="background:rgba(250, 204, 21, 0.08); border:2px dashed rgba(250, 204, 21, 0.45); border-radius:18px; padding:24px 20px; margin:10px auto 20px; max-width:320px;">
      <div style="font-size:36px; margin-bottom:8px;">🔒</div>
      <div style="color:#facc15; font-weight:800; font-size:15px; margin-bottom:6px; text-transform:uppercase; letter-spacing:1px;">
        Admission QR ${isMulti ? 'Codes' : 'Code'} Locked
      </div>
      <div style="font-size:13px; color:#cbd5e1; line-height:1.45;">
        Complete your Venmo payment of <strong>$${totalAmount}.00</strong> below to unlock your ${isMulti ? `${tickets.length} admission passes` : 'admission pass'}. Once verified by organizers, your active QR ${isMulti ? 'codes' : 'code'} will unlock and a confirmation will be emailed.
      </div>
    </div>
    <div style="font-size:13px; color:#facc15; margin-bottom:20px;">
      ⏳ Payment pending confirmation. Complete Venmo transfer to activate ${isMulti ? 'passes' : 'pass'}.
    </div>
  `;

  const attendeeListHtml = tickets.map(t => t.buyerName).join(', ');
  const ticketIdListHtml = tickets.map(t => t.ticketId).join(' · ');

  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Your Ticket Receipt · Banda Night 2027</title>
</head>
<body style="margin:0; padding:0; background-color:#07020f; font-family:-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color:#ffffff;">
  
  <!-- Outer wrapper table -->
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#07020f; padding:30px 10px;">
    <tr>
      <td align="center">
        
        <!-- Main Card Container -->
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:540px; background:linear-gradient(160deg, #16062a 0%, #0d0319 50%, #080112 100%); border:1px solid rgba(168, 85, 247, 0.4); border-radius:24px; overflow:hidden; box-shadow:0 25px 60px rgba(0,0,0,0.8);">
          
          <!-- Header Banner -->
          <tr>
            <td style="background:linear-gradient(90deg, #6b21a8 0%, #9333ea 50%, #c026d3 100%); padding:24px 20px; text-align:center;">
              <div style="font-size:12px; font-weight:800; letter-spacing:2px; color:rgba(255,255,255,0.85); text-transform:uppercase; margin-bottom:4px;">
                Sigma Lambda Beta International Fraternity Inc.
              </div>
              <h1 style="margin:0; font-size:24px; font-weight:900; letter-spacing:1px; color:#ffffff; text-transform:uppercase;">
                🎺 Banda Night 2027
              </h1>
              <div style="font-size:12px; font-weight:700; color:#f5d0fe; margin-top:4px;">
                Sigma Gamma Chapter · ${isMulti ? `${tickets.length} Official Tickets` : 'Official Ticket Receipt'}
              </div>
            </td>
          </tr>

          <!-- Main Content -->
          <tr>
            <td style="padding:28px 24px; text-align:center;">
              
              <div style="font-size:15px; color:#e9d5ff; margin-bottom:18px;">
                Hi <strong>${ticket.buyerName || 'Attendee'}</strong>, thank you for your support! Here ${isMulti ? `are your ${tickets.length} official admission passes and receipt` : 'is your official admission pass and receipt'}.
              </div>

              ${qrSectionHtml}

              <!-- Button: View Pass Online -->
              <div style="margin:20px 0 25px;">
                <a href="${ticketPassUrl}" target="_blank" style="display:inline-block; background:linear-gradient(135deg, #a855f7 0%, #ec4899 100%); color:#ffffff; font-size:15px; font-weight:800; text-decoration:none; padding:14px 28px; border-radius:12px; box-shadow:0 6px 20px rgba(168, 85, 247, 0.4);">
                  🎟️ Open My Digital Ticket ${isMulti ? 'Passes' : 'Pass'}
                </a>
              </div>

              <!-- Venmo Instructions (if applicable) -->
              ${venmoBoxHtml}

              <!-- Details Table -->
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:rgba(88, 28, 135, 0.18); border:1px solid rgba(192, 132, 252, 0.25); border-radius:14px; margin:18px 0; text-align:left;">
                <tr>
                  <td style="padding:10px 16px; border-bottom:1px solid rgba(168, 85, 247, 0.15); color:#a855f7; font-size:13px;">${isMulti ? 'Attendees' : 'Attendee'}</td>
                  <td align="right" style="padding:10px 16px; border-bottom:1px solid rgba(168, 85, 247, 0.15); color:#ffffff; font-weight:700; font-size:13px;">${attendeeListHtml}</td>
                </tr>
                <tr>
                  <td style="padding:10px 16px; border-bottom:1px solid rgba(168, 85, 247, 0.15); color:#a855f7; font-size:13px;">Ticket Tier</td>
                  <td align="right" style="padding:10px 16px; border-bottom:1px solid rgba(168, 85, 247, 0.15); color:#ffffff; font-weight:700; font-size:13px;">${isMulti ? `${tickets.length} × ` : ''}${ticket.tier}</td>
                </tr>
                <tr>
                  <td style="padding:10px 16px; border-bottom:1px solid rgba(168, 85, 247, 0.15); color:#a855f7; font-size:13px;">Total Amount</td>
                  <td align="right" style="padding:10px 16px; border-bottom:1px solid rgba(168, 85, 247, 0.15); color:#ffffff; font-weight:700; font-size:13px;">$${totalAmount}.00</td>
                </tr>
                <tr>
                  <td style="padding:10px 16px; border-bottom:1px solid rgba(168, 85, 247, 0.15); color:#a855f7; font-size:13px;">Payment Status</td>
                  <td align="right" style="padding:10px 16px; border-bottom:1px solid rgba(168, 85, 247, 0.15);">${paymentStatusHtml}</td>
                </tr>
                <tr>
                  <td style="padding:10px 16px; border-bottom:1px solid rgba(168, 85, 247, 0.15); color:#a855f7; font-size:13px;">Payment Method</td>
                  <td align="right" style="padding:10px 16px; border-bottom:1px solid rgba(168, 85, 247, 0.15); color:#ffffff; font-size:13px;">${ticket.method === 'VENMO' ? 'Venmo' : `${ticket.cardBrand || 'Card'} (•••• ${ticket.cardLast4 || 'Card'})`}</td>
                </tr>
                <tr>
                  <td style="padding:10px 16px; color:#a855f7; font-size:13px;">${isMulti ? 'Ticket IDs' : 'Ticket ID'}</td>
                  <td align="right" style="padding:10px 16px; color:#f0abfc; font-family:monospace; font-weight:700; font-size:12px;">${ticketIdListHtml}</td>
                </tr>
              </table>

              <!-- Event Logistics Box -->
              <div style="background:rgba(255, 255, 255, 0.03); border:1px solid rgba(255, 255, 255, 0.08); border-radius:14px; padding:16px; margin:22px 0; text-align:left; font-size:13px; line-height:1.55; color:#d8b4fe;">
                <div style="font-weight:700; color:#ffffff; font-size:14px; margin-bottom:6px;">
                  📍 Event Details & Guidelines:
                </div>
                • <strong>Date:</strong> Saturday, January 9th, 2027<br>
                • <strong>Time:</strong> Doors Open at 9:00 PM PST<br>
                • <strong>Featuring Live Banda:</strong> "La Tormentosa"<br>
                • <strong>Food:</strong> Authentic Mexican Tacos on sale all night!<br>
                • <strong>Requirements:</strong> Physical Gov/Student ID required at entrance (18+ to enter, 21+ to drink).<br>
                • <strong>Check-in:</strong> Each QR code is uniquely encrypted and valid for single admission.
              </div>

              <!-- Scholarship Memorial Note -->
              <div style="border-top:1px solid rgba(168, 85, 247, 0.2); padding-top:18px; margin-top:20px; font-size:12px; color:#9ca3af; line-height:1.5;">
                💜 <em>In Honor of Brother Hector "Hermes" Serrano. Proceeds proudly support the <strong>Vamos a Volar Scholarship Fund</strong>.</em>
              </div>

            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="background:rgba(0,0,0,0.4); padding:18px 20px; text-align:center; font-size:11px; color:#6b7280; border-top:1px solid rgba(168, 85, 247, 0.15);">
              Sigma Lambda Beta International Fraternity Inc. · Sigma Gamma Chapter<br>
              Opportunity for Wisdom, Wisdom for Culture.<br>
              Questions or issues? Contact chapter organizers via Instagram or email.
            </td>
          </tr>

        </table>

      </td>
    </tr>
  </table>

</body>
</html>
  `.trim();
}

/**
 * Plain-text fallback for email clients that do not render HTML
 */
function buildReceiptText(ticketOrList, config = {}, baseUrl = 'https://banda-night-2026-1.onrender.com') {
  const tickets = Array.isArray(ticketOrList) ? ticketOrList : [ticketOrList];
  const ticket = tickets[0];
  const isMulti = tickets.length > 1;
  const totalAmount = tickets.reduce((sum, t) => sum + (t.price || 0), 0);
  const isPaid = tickets.every(t => t.paymentStatus === 'PAID');
  const isVenmo = ticket.method === 'VENMO' || ticket.paymentMethod === 'venmo';
  const venmoHandle = config.venmoUsername || 'Betas_UCSB';

  return `
SIGMA LAMBDA BETA - BANDA NIGHT 2027
Official Admission Ticket${isMulti ? 's' : ''} & Receipt
======================================================

Hi ${ticket.buyerName || 'Attendee'},

Thank you for your purchase! Here ${isMulti ? `are your ${tickets.length} official ticket passes` : 'is your official ticket receipt'} for Banda Night 2027.

TICKET DETAILS:
${tickets.map((t, i) => `- Pass ${i + 1}: ${t.buyerName} · ${t.ticketId} (${baseUrl}/ticket.html?id=${t.ticketId})`).join('\n')}
- Tier: ${isMulti ? `${tickets.length} × ` : ''}${ticket.tier}
- Total Price: $${totalAmount}.00
- Payment Status: ${ticket.paymentStatus || 'PAID'}
- Payment Method: ${ticket.method}

${(isVenmo && !isPaid) ? `
⚠️ ACTION REQUIRED — VENMO PAYMENT INSTRUCTIONS:
Please send $${totalAmount}.00 to @${venmoHandle} on Venmo with note: Banda Night - ${isMulti ? `${tickets.length}x - ` : ''}${ticket.ticketId}
Your QR code admission pass${isMulti ? 'es' : ''} will unlock automatically once verified by chapter organizers.
` : ''}

EVENT LOGISTICS:
- Date: Saturday, January 9th, 2027
- Doors Open: 9:00 PM PST
- Featuring: Live Banda "La Tormentosa"
- Requirements: Physical Gov/Student ID required for entry (18+ to enter, 21+ to drink).
- ${isPaid ? 'Show your unique QR code(s) at the door for entry (one scan per guest).' : 'NOTE: Your entry QR code is currently locked pending Venmo payment verification.'}

Proceeds honor Brother Hector "Hermes" Serrano through the Vamos a Volar Scholarship Fund.

Sigma Lambda Beta International Fraternity Inc.
Sigma Gamma Chapter
======================================================
  `.trim();
}

/**
 * High-level function to send the ticket receipt (supports single ticket or array of tickets)
 */
async function sendTicketReceipt(ticketOrList, config = {}, baseUrl = 'https://banda-night-2026-1.onrender.com') {
  const tickets = Array.isArray(ticketOrList) ? ticketOrList : [ticketOrList];
  const primary = tickets[0];
  if (!primary || !primary.buyerEmail) {
    throw new Error('Buyer email is missing; cannot send receipt.');
  }

  // Use different subject lines depending on payment state:
  // - Venmo pending: prompt to pay (not a confirmed ticket)
  // - Paid / Stripe confirmed: official pass delivery
  const isPending = tickets.some(t => t.paymentStatus === 'VENMO_PENDING') || config.isPendingEmail;
  const countLabel = tickets.length > 1 ? ` (${tickets.length} Tickets)` : '';
  const subject = isPending
    ? `⏳ Action Required — Complete Your Venmo Payment · Banda Night 2027 (${primary.ticketId})`
    : `🎟 Your Ticket${tickets.length > 1 ? 's Are' : ' is'} Activated${countLabel} — Banda Night 2027 (${primary.ticketId})`;

  const html = buildReceiptHtml(tickets, config, baseUrl);
  const text = buildReceiptText(tickets, config, baseUrl);

  return await sendEmail({
    to: primary.buyerEmail,
    subject,
    html,
    text,
    config,
  });
}

/**
 * Send a quick test email to verify credentials
 */
async function sendTestEmail(toEmail, config = {}, baseUrl = 'https://banda-night-2026-1.onrender.com') {
  const sampleTicket = {
    ticketId: 'SLB-TEST-' + Math.random().toString(36).substring(2, 8).toUpperCase(),
    buyerName: 'Test Attendee',
    buyerEmail: toEmail,
    tier: 'Early Bird (Test)',
    price: 15,
    method: 'CARD',
    paymentStatus: 'PAID',
    cardBrand: 'Visa',
    cardLast4: '4242',
    purchasedAt: new Date().toISOString(),
    securityToken: 'test-token-12345',
  };

  const subject = `🧪 Test Email Receipt · Banda Night 2027`;
  const html = buildReceiptHtml(sampleTicket, config, baseUrl);
  const text = buildReceiptText(sampleTicket, config, baseUrl);

  return await sendEmail({
    to: toEmail,
    subject,
    html,
    text,
    config,
  });
}

module.exports = {
  sendEmail,
  sendTicketReceipt,
  sendTestEmail,
  buildReceiptHtml,
  buildReceiptText,
};
