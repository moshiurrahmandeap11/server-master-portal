import nodemailer, { type Transporter } from 'nodemailer';

export interface EmailPayload {
  to: string;
  subject: string;
  html: string;
  text?: string;
}

let cachedTransporter: Transporter | null = null;

function getTransporter(): Transporter | null {
  if (cachedTransporter) return cachedTransporter;
  const host = process.env.SMTP_HOST;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  if (!host || !user || !pass) return null;

  cachedTransporter = nodemailer.createTransport({
    host,
    port: Number(process.env.SMTP_PORT || 587),
    secure: Number(process.env.SMTP_PORT || 587) === 465,
    auth: { user, pass },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
  });
  return cachedTransporter;
}

export async function sendEmailSafely(payload: EmailPayload): Promise<boolean> {
  if (!payload.to || !payload.to.includes('@')) return false;

  const resendKey = process.env.RESEND_API_KEY;
  const resendFromAddr =
    process.env.RESEND_FROM_EMAIL || process.env.EMAIL_FROM || 'চাকরি সেবা <noreply@moshiur.pro>';

  if (resendKey) {
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resendKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: resendFromAddr,
          to: [payload.to],
          subject: payload.subject,
          html: payload.html,
          text: payload.text,
        }),
      });
      if (res.ok) return true;
      const errBody = await res.text().catch(() => '');
      console.warn('[mailer] Resend HTTP', res.status, errBody.slice(0, 160));
    } catch (err: any) {
      console.warn('[mailer] Resend failed:', err?.message);
    }
  }

  const transporter = getTransporter();
  if (!transporter) {
    console.warn(`[mailer] No RESEND_API_KEY or SMTP config found — email skipped for ${payload.to}`);
    return false;
  }

  const smtpUser = process.env.SMTP_USER;
  const rawSmtpFrom = process.env.SMTP_FROM || '';
  const smtpFromAddr =
    rawSmtpFrom && rawSmtpFrom.includes('@')
      ? rawSmtpFrom.includes('<')
        ? rawSmtpFrom
        : `চাকরি সেবা <${smtpUser || rawSmtpFrom}>`
      : smtpUser
      ? `চাকরি সেবা <${smtpUser}>`
      : resendFromAddr;

  try {
    await transporter.sendMail({
      from: smtpFromAddr,
      to: payload.to,
      subject: payload.subject,
      html: payload.html,
      text: payload.text,
    });
    return true;
  } catch (err: any) {
    console.warn(`[mailer] SMTP failed for ${payload.to} (from=${smtpFromAddr}):`, err?.message);
    return false;
  }
}
