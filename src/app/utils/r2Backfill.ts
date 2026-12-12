import path from 'path';
import { prisma } from '../lib/prisma';
import {
  extractR2KeyFromUrl,
  toProtectedPrivateUrl,
  ensureR2ObjectAtKey,
  isR2Configured,
} from './r2Storage';

const CANDIDATE_DOC_FIELDS = [
  'avatarUrl',
  'photoUrl',
  'signatureUrl',
  'nidFrontUrl',
  'nidBackUrl',
  'fatherNidUrl',
  'motherNidUrl',
  'nagorikCertificateUrl',
  'birthCertificateUrl',
  'characterCertificateUrl',
  'quotaCertificateUrl',
] as const;

function needsPrivateMigration(raw?: string | null): boolean {
  if (!raw) return false;
  const s = String(raw).trim();
  if (!s) return false;
  if (/^\/api\/uploads\/(?:candidate-documents|applicant-copies)\//i.test(s)) return false;
  return /r2\.dev|r2\.cloudflarestorage\.com|^\/uploads\/(?:candidate-documents|applicant-copies)\//i.test(s);
}

export interface BackfillResult {
  dryRun: boolean;
  r2Configured: boolean;
  candidatesUpdated: number;
  candidateDocumentsUpdated: number;
  applicationsUpdated: number;
  r2ObjectsCopied: number;
  samples: Array<{ model: string; id: string; field: string; from: string; to: string }>;
}

export async function runPrivateR2Backfill(dryRun = false): Promise<BackfillResult> {
  const r2Ready = isR2Configured();
  let candidatesUpdated = 0;
  let candidateDocumentsUpdated = 0;
  let applicationsUpdated = 0;
  let r2ObjectsCopied = 0;
  const samples: BackfillResult['samples'] = [];

  const recordSample = (model: string, id: string, field: string, from: string, to: string) => {
    if (samples.length < 25) {
      samples.push({ model, id, field, from, to });
    }
  };

  // 1. Candidate profile document URLs
  const candidates = await prisma.candidate.findMany({
    select: {
      id: true,
      avatarUrl: true,
      photoUrl: true,
      signatureUrl: true,
      nidFrontUrl: true,
      nidBackUrl: true,
      fatherNidUrl: true,
      motherNidUrl: true,
      nagorikCertificateUrl: true,
      birthCertificateUrl: true,
      characterCertificateUrl: true,
      quotaCertificateUrl: true,
    },
  });

  for (const c of candidates) {
    const updateData: Record<string, string> = {};
    for (const field of CANDIDATE_DOC_FIELDS) {
      const val = c[field];
      if (!needsPrivateMigration(val)) continue;
      const nextUrl = toProtectedPrivateUrl(val, 'candidate-documents');
      if (!nextUrl || nextUrl === val) continue;

      if (!dryRun && r2Ready && val) {
        const srcKey = extractR2KeyFromUrl(val);
        const targetKey = `candidate-documents/${path.basename(nextUrl)}`;
        if (srcKey && srcKey !== targetKey) {
          const copied = await ensureR2ObjectAtKey(srcKey, targetKey);
          if (copied) r2ObjectsCopied++;
        }
      }
      updateData[field] = nextUrl;
      recordSample('Candidate', c.id, field, val!, nextUrl);
    }
    if (Object.keys(updateData).length > 0) {
      if (!dryRun) {
        await prisma.candidate.update({ where: { id: c.id }, data: updateData });
      }
      candidatesUpdated++;
    }
  }

  // 2. CandidateDocument records
  const docs = await prisma.candidateDocument.findMany({
    select: { id: true, fileUrl: true },
  });
  for (const d of docs) {
    if (!needsPrivateMigration(d.fileUrl)) continue;
    const nextUrl = toProtectedPrivateUrl(d.fileUrl, 'candidate-documents');
    if (!nextUrl || nextUrl === d.fileUrl) continue;

    if (!dryRun && r2Ready) {
      const srcKey = extractR2KeyFromUrl(d.fileUrl);
      const targetKey = `candidate-documents/${path.basename(nextUrl)}`;
      if (srcKey && srcKey !== targetKey) {
        const copied = await ensureR2ObjectAtKey(srcKey, targetKey);
        if (copied) r2ObjectsCopied++;
      }
      await prisma.candidateDocument.update({ where: { id: d.id }, data: { fileUrl: nextUrl } });
    }
    candidateDocumentsUpdated++;
    recordSample('CandidateDocument', d.id, 'fileUrl', d.fileUrl, nextUrl);
  }

  // 3. ApplicationRequest applicant copies & admit cards
  const apps = await prisma.applicationRequest.findMany({
    where: {
      OR: [
        { applicantCopyPdfUrl: { not: null } },
        { admitCardUrl: { not: null } },
      ],
    },
    select: { id: true, applicantCopyPdfUrl: true, admitCardUrl: true },
  });
  for (const app of apps) {
    const updateData: Record<string, string> = {};
    for (const field of ['applicantCopyPdfUrl', 'admitCardUrl'] as const) {
      const val = app[field];
      if (!needsPrivateMigration(val)) continue;
      const nextUrl = toProtectedPrivateUrl(val, 'applicant-copies');
      if (!nextUrl || nextUrl === val) continue;

      if (!dryRun && r2Ready && val) {
        const srcKey = extractR2KeyFromUrl(val);
        const targetKey = `applicant-copies/${path.basename(nextUrl)}`;
        if (srcKey && srcKey !== targetKey) {
          const copied = await ensureR2ObjectAtKey(srcKey, targetKey);
          if (copied) r2ObjectsCopied++;
        }
      }
      updateData[field] = nextUrl;
      recordSample('ApplicationRequest', app.id, field, val!, nextUrl);
    }
    if (Object.keys(updateData).length > 0) {
      if (!dryRun) {
        await prisma.applicationRequest.update({ where: { id: app.id }, data: updateData });
      }
      applicationsUpdated++;
    }
  }

  return {
    dryRun,
    r2Configured: r2Ready,
    candidatesUpdated,
    candidateDocumentsUpdated,
    applicationsUpdated,
    r2ObjectsCopied,
    samples,
  };
}
