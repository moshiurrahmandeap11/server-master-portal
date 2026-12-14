import { Prisma } from '../../generated/prisma';

const BOARD_LEVEL_PATTERN = /^(jsc|jdc|ssc|hsc|dakhil|alim|৮ম|মাধ্যমিক|উচ্চ মাধ্যমিক)/i;

export function formatEducationRecord(e: any) {
  if (!e) return e;
  const levelStr = String(e.level || '');
  const isBoardLevel = BOARD_LEVEL_PATTERN.test(levelStr);

  const board = e.board ?? (isBoardLevel ? e.boardUniversity || '' : '');
  const university = e.university ?? e.institute ?? (!isBoardLevel ? e.boardUniversity || '' : '');
  const boardOrUni =
    e.boardUniversity ||
    [board, university].map((v) => String(v || '').trim()).filter(Boolean).join(' / ');

  return {
    ...e,
    degree: e.examTitle || '',
    board,
    university,
    boardOrUni,
    roll: e.rollNumber || '',
    reg: e.regNumber || '',
    year: String(e.passingYear || ''),
    result: e.gpaCgpa ? String(e.gpaCgpa) : e.resultType || '',
    majorSubject: e.groupMajor || '',
    institutionName: university || e.institute || '',
  };
}

export async function syncCandidateEducations(
  tx: Prisma.TransactionClient,
  candidateId: string,
  incomingEdu: any[],
) {
  const existingRecords = await tx.educationRecord.findMany({
    where: { candidateId },
    select: { id: true },
  });
  const existingIds = new Set(existingRecords.map((r) => r.id));
  const keepIds = new Set<string>();

  for (const item of incomingEdu) {
    if (!item) continue;

    const rawYear = String(item.year || item.passingYear || '2020').replace(/[^0-9]/g, '');
    const passingYear = parseInt(rawYear, 10) || 2020;

    let parsedGpa: number | null = null;
    if (typeof item.gpaCgpa === 'number') {
      parsedGpa = item.gpaCgpa;
    } else if (typeof item.result === 'string') {
      const numMatch = item.result.match(/[0-9]+(?:\.[0-9]+)?/);
      if (numMatch) parsedGpa = parseFloat(numMatch[0]);
    }

    const cleanBoard = typeof item.board === 'string' && item.board.trim() ? item.board.trim() : null;
    const cleanUniversity =
      typeof item.university === 'string' && item.university.trim()
        ? item.university.trim()
        : typeof item.institutionName === 'string' && item.institutionName.trim()
        ? item.institutionName.trim()
        : typeof item.institute === 'string' && item.institute.trim()
        ? item.institute.trim()
        : null;

    const combinedBoardUni =
      [cleanBoard, cleanUniversity].filter(Boolean).join(' / ') ||
      (typeof item.boardOrUni === 'string' && item.boardOrUni.trim() ? item.boardOrUni.trim() : null) ||
      (typeof item.boardUniversity === 'string' && item.boardUniversity.trim() ? item.boardUniversity.trim() : null);

    const eduData = {
      level: String(item.level || 'SSC'),
      examTitle: String(item.degree || item.examTitle || 'ডিগ্রি'),
      groupMajor: item.majorSubject || item.groupMajor || null,
      board: cleanBoard,
      university: cleanUniversity,
      boardUniversity: combinedBoardUni,
      institute: cleanUniversity,
      rollNumber: item.roll ? String(item.roll) : item.rollNumber ? String(item.rollNumber) : null,
      regNumber: item.reg ? String(item.reg) : item.regNumber ? String(item.regNumber) : null,
      passingYear,
      resultType: typeof item.result === 'string' ? item.result : item.resultType || null,
      gpaCgpa: parsedGpa,
      scale: typeof item.scale === 'number' ? item.scale : null,
    };

    const itemId = item.id && typeof item.id === 'string' ? item.id : null;
    if (itemId && existingIds.has(itemId)) {
      await tx.educationRecord.update({
        where: { id: itemId },
        data: eduData,
      });
      keepIds.add(itemId);
    } else {
      const created = await tx.educationRecord.create({
        data: {
          ...eduData,
          candidateId,
        },
      });
      keepIds.add(created.id);
    }
  }

  const idsToDelete = existingRecords.map((r) => r.id).filter((id) => !keepIds.has(id));
  if (idsToDelete.length > 0) {
    await tx.educationRecord.deleteMany({
      where: { id: { in: idsToDelete }, candidateId },
    });
  }
}
