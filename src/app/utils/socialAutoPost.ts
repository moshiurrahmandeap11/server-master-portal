import crypto from 'crypto';
import { prisma } from '../lib/prisma';

export interface SocialAutoPostSettings {
  telegramEnabled: boolean;
  telegramBotToken: string;
  telegramChatId: string;
  facebookEnabled: boolean;
  facebookPageId: string;
  facebookAccessToken: string;
  autoPostOnPublish: boolean;
  postTemplate?: string;
}

const DEFAULT_SOCIAL_SETTINGS: SocialAutoPostSettings = {
  telegramEnabled: false,
  telegramBotToken: '',
  telegramChatId: '',
  facebookEnabled: false,
  facebookPageId: '',
  facebookAccessToken: '',
  autoPostOnPublish: true,
  postTemplate: '',
};

export async function getSocialAutoPostSettings(): Promise<SocialAutoPostSettings> {
  const settings = await prisma.platformSettings.findUnique({ where: { id: 'global' } });
  const operational =
    settings?.operational && typeof settings.operational === 'object'
      ? (settings.operational as Record<string, any>)
      : {};
  const saved = operational.socialAutoPost && typeof operational.socialAutoPost === 'object'
    ? operational.socialAutoPost
    : {};

  return {
    ...DEFAULT_SOCIAL_SETTINGS,
    ...saved,
    telegramEnabled: Boolean(saved.telegramEnabled),
    facebookEnabled: Boolean(saved.facebookEnabled),
    autoPostOnPublish: saved.autoPostOnPublish !== undefined ? Boolean(saved.autoPostOnPublish) : true,
  };
}

export async function updateSocialAutoPostSettings(
  payload: Partial<SocialAutoPostSettings>
): Promise<SocialAutoPostSettings> {
  const existing = await prisma.platformSettings.findUnique({ where: { id: 'global' } });
  const currentOp =
    existing?.operational && typeof existing.operational === 'object'
      ? (existing.operational as Record<string, any>)
      : {};
  const currentSocial =
    currentOp.socialAutoPost && typeof currentOp.socialAutoPost === 'object'
      ? currentOp.socialAutoPost
      : {};

  const nextSocial: SocialAutoPostSettings = {
    ...DEFAULT_SOCIAL_SETTINGS,
    ...currentSocial,
    ...(payload.telegramEnabled !== undefined ? { telegramEnabled: Boolean(payload.telegramEnabled) } : {}),
    ...(payload.telegramBotToken !== undefined ? { telegramBotToken: String(payload.telegramBotToken).trim() } : {}),
    ...(payload.telegramChatId !== undefined ? { telegramChatId: String(payload.telegramChatId).trim() } : {}),
    ...(payload.facebookEnabled !== undefined ? { facebookEnabled: Boolean(payload.facebookEnabled) } : {}),
    ...(payload.facebookPageId !== undefined ? { facebookPageId: String(payload.facebookPageId).trim() } : {}),
    ...(payload.facebookAccessToken !== undefined ? { facebookAccessToken: String(payload.facebookAccessToken).trim() } : {}),
    ...(payload.autoPostOnPublish !== undefined ? { autoPostOnPublish: Boolean(payload.autoPostOnPublish) } : {}),
    ...(payload.postTemplate !== undefined ? { postTemplate: String(payload.postTemplate) } : {}),
  };

  await prisma.platformSettings.upsert({
    where: { id: 'global' },
    update: {
      operational: {
        ...currentOp,
        socialAutoPost: nextSocial,
      } as any,
    },
    create: {
      id: 'global',
      operational: {
        socialAutoPost: nextSocial,
      } as any,
    },
  });

  return nextSocial;
}

export async function dispatchSocialAutoPost(
  job: any,
  options: { force?: boolean; channels?: Array<'telegram' | 'facebook'> } = {}
): Promise<{
  telegram: { sent: boolean; skipped?: boolean; error?: string };
  facebook: { sent: boolean; skipped?: boolean; error?: string };
}> {
  const cfg = await getSocialAutoPostSettings();
  const result = {
    telegram: { sent: false, skipped: true } as { sent: boolean; skipped?: boolean; error?: string },
    facebook: { sent: false, skipped: true } as { sent: boolean; skipped?: boolean; error?: string },
  };

  if (!options.force && !cfg.autoPostOnPublish) {
    return result;
  }

  const siteUrl = (process.env.FRONTEND_URL || process.env.NEXT_PUBLIC_SITE_URL || 'https://job-portal.moshiur.pro').replace(/\/$/, '');
  const jobUrl = `${siteUrl}/jobs/${job.slug || job.id}`;
  const title = job.titleBn || job.title || 'নতুন চাকরির বিজ্ঞপ্তি';
  const org = job.organization || 'চাকরি সেবা';
  const deadline = job.deadline ? new Date(job.deadline).toISOString().split('T')[0] : '';
  const totalPosts = job.totalPositions || job.totalPosts || 1;

  const messageText = cfg.postTemplate
    ? cfg.postTemplate
        .replace(/\{\{title\}\}/g, title)
        .replace(/\{\{organization\}\}/g, org)
        .replace(/\{\{deadline\}\}/g, deadline)
        .replace(/\{\{positions\}\}/g, String(totalPosts))
        .replace(/\{\{url\}\}/g, jobUrl)
    : `📢 নতুন নিয়োগ বিজ্ঞপ্তি!\n\n🏢 প্রতিষ্ঠান: ${org}\n📌 পদ/শিরোনাম: ${title}\n👥 মোট পদ: ${totalPosts}টি${deadline ? `\n⏳ আবেদনের শেষ তারিখ: ${deadline}` : ''}\n\n🔗 বিস্তারিত ও আবেদন: ${jobUrl}`;

  const wantTelegram = !options.channels || options.channels.includes('telegram');
  const wantFacebook = !options.channels || options.channels.includes('facebook');

  if (wantTelegram && cfg.telegramEnabled && cfg.telegramBotToken && cfg.telegramChatId) {
    result.telegram = { sent: false, skipped: false };
    try {
      const tgRes = await fetch(`https://api.telegram.org/bot${cfg.telegramBotToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: cfg.telegramChatId,
          text: messageText,
          disable_web_page_preview: false,
        }),
      });
      if (tgRes.ok) {
        result.telegram = { sent: true };
      } else {
        const errBody = await tgRes.text().catch(() => '');
        result.telegram = { sent: false, error: `HTTP ${tgRes.status}: ${errBody.slice(0, 120)}` };
      }
      await prisma.notificationDelivery
        .create({
          data: {
            id: `DLV-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
            channel: 'telegram',
            recipient: cfg.telegramChatId,
            title,
            message: messageText,
            status: result.telegram.sent ? 'sent' : 'failed',
            jobId: job.id || null,
          },
        })
        .catch(() => {});
    } catch (err: any) {
      result.telegram = { sent: false, error: err?.message || 'Telegram request failed' };
    }
  }

  if (wantFacebook && cfg.facebookEnabled && cfg.facebookPageId && cfg.facebookAccessToken) {
    result.facebook = { sent: false, skipped: false };
    try {
      const fbRes = await fetch(`https://graph.facebook.com/v19.0/${encodeURIComponent(cfg.facebookPageId)}/feed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: messageText,
          link: jobUrl,
          access_token: cfg.facebookAccessToken,
        }),
      });
      if (fbRes.ok) {
        result.facebook = { sent: true };
      } else {
        const errBody = await fbRes.text().catch(() => '');
        result.facebook = { sent: false, error: `HTTP ${fbRes.status}: ${errBody.slice(0, 120)}` };
      }
      await prisma.notificationDelivery
        .create({
          data: {
            id: `DLV-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
            channel: 'facebook',
            recipient: cfg.facebookPageId,
            title,
            message: messageText,
            status: result.facebook.sent ? 'sent' : 'failed',
            jobId: job.id || null,
          },
        })
        .catch(() => {});
    } catch (err: any) {
      result.facebook = { sent: false, error: err?.message || 'Facebook request failed' };
    }
  }

  return result;
}

export async function triggerFrontendRevalidation(paths: string[]): Promise<void> {
  try {
    const frontendUrl = (process.env.FRONTEND_URL || process.env.NEXT_PUBLIC_SITE_URL || 'https://job-portal.moshiur.pro').replace(/\/$/, '');
    const secret = process.env.REVALIDATE_SECRET || process.env.ADMIN_REVALIDATE_SECRET || '';
    await fetch(`${frontendUrl}/api/revalidate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(secret ? { 'x-revalidate-secret': secret } : {}),
      },
      body: JSON.stringify({ paths }),
      signal: AbortSignal.timeout(4000),
    }).catch(() => {});
  } catch {
    // Non-blocking cache invalidation
  }
}
