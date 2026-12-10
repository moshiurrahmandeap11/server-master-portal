import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { prisma } from '../app/lib/prisma';
import { env } from '../app/config/env';
import { isR2Configured, uploadAndRemoveLocalIfR2, getR2PublicUrl } from '../app/utils/r2Storage';

function inferContentType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.svg') return 'image/svg+xml';
  if (ext === '.pdf') return 'application/pdf';
  return 'application/octet-stream';
}

async function migrateFolder(subdir: 'media' | 'candidate-documents' | 'applicant-copies') {
  const dir = path.resolve(env.CHAKRI_UPLOAD_DIR, subdir);
  if (!fs.existsSync(dir)) return { uploaded: 0, failed: 0 };

  const entries = fs.readdirSync(dir, { withFileTypes: true });
  let uploaded = 0;
  let failed = 0;

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const fullPath = path.join(dir, entry.name);
    const key = `${subdir}/${entry.name}`;
    const url = await uploadAndRemoveLocalIfR2(fullPath, key, inferContentType(fullPath));
    if (url) {
      uploaded++;
      console.log(`[migrated] ${key} -> ${url}`);
    } else {
      failed++;
      console.warn(`[failed] ${key}`);
    }
  }
  return { uploaded, failed };
}

async function rewritePublicMediaUrls() {
  const rewrite = (raw?: string | null): string | null => {
    if (!raw) return null;
    const match = raw.match(/^\/(?:api\/)?uploads\/media\/([^/?#]+)/i);
    if (!match?.[1]) return null;
    return getR2PublicUrl(`media/${match[1]}`);
  };

  let updatedCount = 0;
  const mediaItems = await prisma.mediaItem.findMany({
    where: { fileUrl: { contains: '/uploads/media/' } },
    select: { id: true, fileUrl: true },
  });
  for (const item of mediaItems) {
    const nextUrl = rewrite(item.fileUrl);
    if (nextUrl && nextUrl !== item.fileUrl) {
      await prisma.mediaItem.update({ where: { id: item.id }, data: { fileUrl: nextUrl } });
      updatedCount++;
    }
  }

  const orgs = await prisma.organization.findMany({
    where: { logoUrl: { contains: '/uploads/media/' } },
    select: { id: true, logoUrl: true },
  });
  for (const org of orgs) {
    const nextUrl = rewrite(org.logoUrl);
    if (nextUrl && nextUrl !== org.logoUrl) {
      await prisma.organization.update({ where: { id: org.id }, data: { logoUrl: nextUrl } });
      updatedCount++;
    }
  }

  const jobs = await prisma.jobCircular.findMany({
    where: { bannerUrl: { contains: '/uploads/media/' } },
    select: { id: true, bannerUrl: true },
  });
  for (const job of jobs) {
    const nextUrl = rewrite(job.bannerUrl);
    if (nextUrl && nextUrl !== job.bannerUrl) {
      await prisma.jobCircular.update({ where: { id: job.id }, data: { bannerUrl: nextUrl } });
      updatedCount++;
    }
  }

  console.log(`[db] Rewrote ${updatedCount} public media URLs to R2 CDN.`);
}

async function main() {
  if (!isR2Configured()) {
    console.error('R2 is not configured. Aborting migration.');
    process.exit(1);
  }

  for (const folder of ['media', 'candidate-documents', 'applicant-copies'] as const) {
    const res = await migrateFolder(folder);
    console.log(`[summary] ${folder}: uploaded=${res.uploaded}, failed=${res.failed}`);
  }

  await rewritePublicMediaUrls();
  await prisma.$disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
