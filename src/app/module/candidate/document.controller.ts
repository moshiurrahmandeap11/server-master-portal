import fs from 'fs';
import path from 'path';
import { Request, Response } from 'express';
import { catchAsync } from '../../shared/catchAsync';
import { prisma } from '../../lib/prisma';
import { env } from '../../config/env';
import { DocumentType } from '../../../generated/prisma';
import { processCandidateImage } from '../../utils/imageProcessor';
import { uploadAndRemoveLocalIfR2, deleteFileFromR2IfConfigured, toProtectedPrivateUrl } from '../../utils/r2Storage';

const fieldMap: Record<string, string> = {
  photo: 'photoUrl',
  signature: 'signatureUrl',
  nid_front: 'nidFrontUrl',
  nid_back: 'nidBackUrl',
  father_nid: 'fatherNidUrl',
  mother_nid: 'motherNidUrl',
  nagorik_certificate: 'nagorikCertificateUrl',
  birth_certificate: 'birthCertificateUrl',
  character_certificate: 'characterCertificateUrl',
  quota_certificate: 'quotaCertificateUrl',
};

function mapToPrismaDocType(type: string): DocumentType {
  switch (type.toLowerCase()) {
    case 'photo':
      return DocumentType.PHOTO_300x300;
    case 'signature':
      return DocumentType.SIGNATURE_300x80;
    case 'nid_front':
    case 'nid_back':
    case 'father_nid':
    case 'mother_nid':
    case 'nid_card':
      return DocumentType.NID_CARD;
    case 'birth_certificate':
      return DocumentType.BIRTH_CERTIFICATE;
    case 'quota_certificate':
    case 'noc':
    case 'departmental_noc':
      return DocumentType.QUOTA_CERTIFICATE;
    case 'experience':
    case 'experience_certificate':
      return DocumentType.OTHER;
    default:
      return DocumentType.OTHER;
  }
}

export const documentController = {
  uploadDocument: catchAsync(async (req: Request, res: Response) => {
    const candidateId = req.user?.candidateId;
    if (!candidateId) {
      return res.status(401).json({ success: false, error: 'অনুগ্রহ করে প্রথমে লগইন করুন।' });
    }

    if (!req.file) {
      return res.status(400).json({ success: false, error: 'কোনো ফাইল পাওয়া যায়নি।' });
    }

    const docType = ((req.body?.docType as string) || 'photo').trim();
    const docTitle = ((req.body?.docTitle as string) || 'প্রয়োজনীয় প্রমাণপত্র').trim();
    const category = ((req.body?.category as string) || docType).trim();
    const replaceDocId = req.body?.replaceDocId as string | undefined;

    // Standardize photo (300x300, <100KB) or signature (300x80, <60KB) via sharp
    let finalFilePath = req.file.path;
    let finalFileName = req.file.filename;
    let finalFileSize = req.file.size;
    let finalMimeType = req.file.mimetype;

    try {
      const processed = await processCandidateImage(req.file.path, docType);
      if (processed) {
        finalFilePath = processed.filePath;
        finalFileName = path.basename(processed.filePath);
        finalFileSize = processed.fileSize;
        finalMimeType = processed.mimeType;
      }
    } catch (imgErr: any) {
      console.warn('[documentController] Sharp image processing skipped:', imgErr?.message);
    }

    // Cloudflare R2 primary storage (removes local temp file once uploaded); expose via authenticated route
    await uploadAndRemoveLocalIfR2(
      finalFilePath,
      `candidate-documents/${finalFileName}`,
      finalMimeType,
    );

    // Protected relative URL served only to owning candidate or admin (with R2 signed fallback)
    const relativeUrl = `/api/uploads/candidate-documents/${finalFileName}`;

    // 1. Update Candidate profile field if it's an official standard document
    const candidateField = fieldMap[docType];
    if (candidateField) {
      const updateData: any = { [candidateField]: relativeUrl };
      if (docType === 'photo') {
        updateData.avatarUrl = relativeUrl;
      }
      await prisma.candidate.update({
        where: { id: candidateId },
        data: updateData,
      });
    }

    // 2. Save or replace Document record (GUARD-6: auto-replace existing slot for PHOTO_300x300 / SIGNATURE_300x80 or matching slotType)
    const prismaDocType = mapToPrismaDocType(docType);
    let docRecord: any;

    let targetExisting = replaceDocId
      ? await prisma.candidateDocument.findFirst({
          where: { id: replaceDocId, candidateId },
        })
      : null;

    if (!targetExisting) {
      const isSingleSlot =
        prismaDocType === DocumentType.PHOTO_300x300 ||
        prismaDocType === DocumentType.SIGNATURE_300x80 ||
        Boolean(fieldMap[docType]);
      if (isSingleSlot) {
        const slotMatches = await prisma.candidateDocument.findMany({
          where: {
            candidateId,
            OR: [
              { slotType: docType },
              ...(prismaDocType === DocumentType.PHOTO_300x300 || prismaDocType === DocumentType.SIGNATURE_300x80
                ? [{ type: prismaDocType }]
                : []),
            ],
          },
          orderBy: { createdAt: 'desc' },
        });
        if (slotMatches.length > 0) {
          targetExisting = slotMatches[0];
          // Clean up any extra legacy duplicates in the same slot
          for (const extra of slotMatches.slice(1)) {
            if (extra.fileUrl) {
              const extraName = path.basename(extra.fileUrl.split('?')[0]);
              const extraPath = path.join(env.CHAKRI_UPLOAD_DIR, 'candidate-documents', extraName);
              if (fs.existsSync(extraPath)) fs.unlinkSync(extraPath);
              await deleteFileFromR2IfConfigured(`candidate-documents/${extraName}`);
            }
            await prisma.candidateDocument.delete({ where: { id: extra.id } }).catch(() => {});
          }
        }
      }
    }

    if (targetExisting) {
      if (targetExisting.fileUrl) {
        const oldName = path.basename(targetExisting.fileUrl.split('?')[0]);
        if (oldName && oldName !== finalFileName) {
          const oldPath = path.join(env.CHAKRI_UPLOAD_DIR, 'candidate-documents', oldName);
          if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
          await deleteFileFromR2IfConfigured(`candidate-documents/${oldName}`);
        }
      }
      docRecord = await prisma.candidateDocument.update({
        where: { id: targetExisting.id },
        data: {
          type: prismaDocType,
          slotType: docType,
          category,
          title: docTitle,
          fileUrl: relativeUrl,
          fileSize: finalFileSize,
          mimeType: finalMimeType,
          isVerified: false,
          verificationStatus: 'pending',
        },
      });
    }

    if (!docRecord) {
      docRecord = await prisma.candidateDocument.create({
        data: {
          candidateId,
          type: prismaDocType,
          slotType: docType,
          category,
          title: docTitle,
          fileUrl: relativeUrl,
          fileSize: finalFileSize,
          mimeType: finalMimeType,
          isVerified: false,
          verificationStatus: 'pending',
        },
      });
    }

    return res.status(200).json({
      success: true,
      fileUrl: relativeUrl,
      fileName: finalFileName,
      docType,
      docTitle,
      document: {
        ...docRecord,
        type: docType,
        slotType: docType,
        fileUrl: relativeUrl,
        dataUrl: relativeUrl,
        uploadDate: new Date().toLocaleDateString('bn-BD'),
      },
    });
  }),

  getDocuments: catchAsync(async (req: Request, res: Response) => {
    const candidateId = req.user?.candidateId;
    if (!candidateId) {
      return res.status(401).json({ success: false, error: 'লগইন আবশ্যক।' });
    }

    const docs = await prisma.candidateDocument.findMany({
      where: { candidateId },
      orderBy: { createdAt: 'desc' },
    });

    const candidate = await prisma.candidate.findUnique({
      where: { id: candidateId },
    });

    const toProtectedDocUrl = (raw?: string | null): string | null =>
      toProtectedPrivateUrl(raw, 'candidate-documents');

    const mapped = docs.map((d) => {
      const resolvedType =
        d.slotType ||
        (d.type === DocumentType.PHOTO_300x300
          ? 'photo'
          : d.type === DocumentType.SIGNATURE_300x80
          ? 'signature'
          : d.type.toLowerCase());
      const safeUrl = toProtectedDocUrl(d.fileUrl) || d.fileUrl;
      return {
        id: d.id,
        title: d.title,
        type: resolvedType,
        slotType: resolvedType,
        category: d.category || resolvedType,
        fileUrl: safeUrl,
        dataUrl: safeUrl,
        fileSize: d.fileSize ? `${Math.round(d.fileSize / 1024)} KB` : '100 KB',
        mimeType: d.mimeType || 'image/jpeg',
        isVerified: d.isVerified,
        verificationStatus: d.verificationStatus,
        verificationRemarks: d.verificationRemarks,
        createdAt: d.createdAt,
        uploadDate: d.createdAt.toLocaleDateString('bn-BD'),
      };
    });

    const safePhoto = toProtectedDocUrl(candidate?.photoUrl || candidate?.avatarUrl);
    const safeSig = toProtectedDocUrl(candidate?.signatureUrl);

    return res.status(200).json({
      success: true,
      documents: mapped,
      profile: candidate ? {
        photoUrl: safePhoto,
        avatarUrl: safePhoto,
        signatureUrl: safeSig,
      } : null,
    });
  }),

  deleteDocument: catchAsync(async (req: Request, res: Response) => {
    const candidateId = req.user?.candidateId;
    if (!candidateId) {
      return res.status(401).json({ success: false, error: 'লগইন আবশ্যক।' });
    }

    const docId = (req.params.id || req.body?.id || req.query?.id) as string;
    if (!docId) {
      return res.status(400).json({ success: false, error: 'ডকুমেন্ট আইডি আবশ্যক।' });
    }

    const doc = await prisma.candidateDocument.findFirst({
      where: { id: docId, candidateId },
    });

    if (doc) {
      if (doc.fileUrl) {
        const docName = path.basename(doc.fileUrl.split('?')[0]);
        const diskPath = path.join(env.CHAKRI_UPLOAD_DIR, 'candidate-documents', docName);
        if (fs.existsSync(diskPath)) {
          fs.unlinkSync(diskPath);
        }
        await deleteFileFromR2IfConfigured(`candidate-documents/${docName}`);
      }

      const candidateField = doc.slotType ? fieldMap[doc.slotType] : undefined;
      if (candidateField) {
        const clearData: any = { [candidateField]: null };
        if (doc.slotType === 'photo') clearData.avatarUrl = null;
        await prisma.candidate.update({
          where: { id: candidateId },
          data: clearData,
        }).catch(() => {});
      }

      await prisma.candidateDocument.delete({
        where: { id: doc.id },
      });
    }

    return res.status(200).json({
      success: true,
      message: 'ডকুমেন্ট সফলভাবে মুছে ফেলা হয়েছে।',
    });
  }),

  updateDocument: catchAsync(async (req: Request, res: Response) => {
    const candidateId = req.user?.candidateId;
    const docId = req.params.id || req.body?.id;
    if (!candidateId || !docId) {
      return res.status(400).json({ success: false, error: 'প্রার্থী বা ডকুমেন্ট আইডি পাওয়া যায়নি।' });
    }
    const existing = await prisma.candidateDocument.findFirst({
      where: { id: docId, candidateId },
    });
    if (!existing) {
      return res.status(404).json({ success: false, error: 'ডকুমেন্ট খুঁজে পাওয়া যায়নি।' });
    }
    const updated = await prisma.candidateDocument.update({
      where: { id: existing.id },
      data: {
        ...(req.body?.title || req.body?.docTitle ? { title: String(req.body.title || req.body.docTitle).trim() } : {}),
        ...(req.body?.category ? { category: String(req.body.category).trim() } : {}),
        ...(req.body?.slotType || req.body?.docType ? { slotType: String(req.body.slotType || req.body.docType).trim() } : {}),
      },
    });
    return res.status(200).json({
      success: true,
      message: 'ডকুমেন্ট আপডেট হয়েছে।',
      document: updated,
      data: updated,
    });
  }),
};
