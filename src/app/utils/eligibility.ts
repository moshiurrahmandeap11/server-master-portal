export interface AgeResult {
  years: number;
  months: number;
  days: number;
}

export interface PositionEligibilityResult {
  positionIndex: number;
  title: string;
  minEducation: string;
  minAge: number;
  maxAge: number;
  eligible: boolean;
  reasons: string[];
}

export function normalizeBnDigits(input: string): string {
  const bnDigits = ['০', '১', '২', '৩', '৪', '৫', '৬', '৭', '৮', '৯'];
  let out = String(input || '').trim();
  bnDigits.forEach((d, idx) => {
    out = out.split(d).join(String(idx));
  });
  return out;
}

export function calculateAgeAt(dobInput: unknown, refInput?: unknown): AgeResult | null {
  if (!dobInput) return null;
  let rawDob = normalizeBnDigits(String(dobInput));
  const dmyMatch = rawDob.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
  if (dmyMatch) {
    rawDob = `${dmyMatch[3]}-${dmyMatch[2].padStart(2, '0')}-${dmyMatch[1].padStart(2, '0')}`;
  }
  const dob = new Date(rawDob);
  if (isNaN(dob.getTime())) return null;

  const ref =
    refInput && !isNaN(Date.parse(String(refInput))) ? new Date(String(refInput)) : new Date();

  let years = ref.getFullYear() - dob.getFullYear();
  let months = ref.getMonth() - dob.getMonth();
  let days = ref.getDate() - dob.getDate();

  if (days < 0) {
    months -= 1;
    days += new Date(ref.getFullYear(), ref.getMonth(), 0).getDate();
  }
  if (months < 0) {
    years -= 1;
    months += 12;
  }

  return { years, months, days };
}

export function hasDepartmentalQuota(candidate: {
  quota?: string | null;
  adminNote?: string | null;
  documents?: Array<{ slotType?: string | null; title?: string | null; category?: string | null }>;
}): boolean {
  const quotaStr = `${candidate.quota || ''} ${candidate.adminNote || ''}`.toLowerCase();
  if (/(departmental|বিভাগীয়|বিভাগীয়|dept|noc)/.test(quotaStr)) return true;

  const docs = Array.isArray(candidate.documents) ? candidate.documents : [];
  return docs.some((d) => {
    const slot = String(d.slotType || d.category || '').toLowerCase();
    const title = String(d.title || '').toLowerCase();
    return slot === 'noc' || slot === 'noc_certificate' || slot === 'departmental_noc' || /(noc|অনাপত্তি|বিভাগীয়|বিভাগীয়)/.test(title);
  });
}

export function hasSpecialAgeQuota(candidate: {
  quota?: string | null;
  adminNote?: string | null;
  quotaCertificateUrl?: string | null;
}): boolean {
  const quotaStr = `${candidate.quota || ''} ${candidate.adminNote || ''}`.toLowerCase();
  return (
    /(freedom|মুক্তিযোদ্ধা|disabled|প্রতিবন্ধী|handicapped|physical|special|autism|ethnic|ক্ষুদ্র|নৃগোষ্ঠী|tribal)/.test(
      quotaStr
    ) || Boolean(candidate.quotaCertificateUrl)
  );
}

export function getCandidateAgeBounds(
  candidate: {
    quota?: string | null;
    adminNote?: string | null;
    quotaCertificateUrl?: string | null;
    documents?: Array<{ slotType?: string | null; title?: string | null; category?: string | null }>;
  },
  jobEligibility: Record<string, any> = {},
  position: Record<string, any> = {}
): { minAge: number; maxAge: number; isDepartmental: boolean; isSpecialQuota: boolean } {
  const parsedMin = Number(position?.minAge ?? jobEligibility?.minAge ?? 18);
  const minAge = Number.isFinite(parsedMin) && parsedMin >= 18 ? parsedMin : 18;

  const parsedMax = Number(position?.maxAge ?? jobEligibility?.maxAge ?? 32);
  const baseMaxAge = Number.isFinite(parsedMax) && parsedMax >= 18 ? parsedMax : 32;

  const isDepartmental = hasDepartmentalQuota(candidate);
  const isSpecialQuota = hasSpecialAgeQuota(candidate);

  let maxAge = baseMaxAge;
  if (isDepartmental) {
    maxAge = Math.max(maxAge, Number(jobEligibility?.departmentalMaxAge || 35));
  } else if (isSpecialQuota) {
    maxAge = Math.max(maxAge, 32);
  }

  return { minAge, maxAge, isDepartmental, isSpecialQuota };
}

export function isAgeWithinBounds(
  age: AgeResult,
  minAge: number,
  maxAge: number,
  strictUpperDay = true
): boolean {
  if (age.years < minAge) return false;
  if (age.years > maxAge) return false;
  if (strictUpperDay && age.years === maxAge && (age.months > 0 || age.days > 0)) {
    return false;
  }
  return true;
}

export function getRequiredEduRank(reqText: string): { rank: number; requiresMbbs: boolean } {
  const lower = String(reqText || '').toLowerCase().trim();
  if (!lower || /^(বিজ্ঞপ্তি|যেকোনো|any|সকল)/.test(lower)) {
    return { rank: 0, requiresMbbs: false };
  }
  if (/(mbbs|এমবিবিএস|bds|medical|মেডিকেল)/.test(lower)) {
    return { rank: 3, requiresMbbs: true };
  }
  if (/(মাস্টার্স|স্নাতকোত্তর|master|msc|m\.sc|mba|m\.com|kamil|কামিল)/.test(lower)) {
    return { rank: 4, requiresMbbs: false };
  }
  if (/(স্নাতক|ডিগ্রি|অনার্স|honour|honors|graduate|graduation|undergraduate|bachelor|\bb\.?\s?(?:sc|a|com|ba)\b|bsc|bba|bcom|fazil|ফাজিল|9th\s*grade|grade[\s-]*9|৯ম\s*গ্রেড|বিসিএস|bcs|assistant\s*director|সহকারী\s*পরিচালক)/.test(lower)) {
    return { rank: 3, requiresMbbs: false };
  }
  if (/(ডিপ্লোমা|diploma|এইচএসসি|hsc|উচ্চ\s*মাধ্যমিক|আলিম|alim)/.test(lower)) {
    return { rank: 2, requiresMbbs: false };
  }
  if (/(এসএসসি|ssc|মাধ্যমিক|দাখিল|dakhil)/.test(lower)) {
    return { rank: 1, requiresMbbs: false };
  }
  return { rank: 0, requiresMbbs: false };
}

export function getCandidateEduProfile(
  educations: Array<{ level?: string | null; examTitle?: string | null; groupMajor?: string | null }> = []
): { maxRank: number; hasMbbs: boolean } {
  let maxRank = 0;
  let hasMbbs = false;

  for (const e of educations) {
    const s = `${e.level || ''} ${e.examTitle || ''} ${e.groupMajor || ''}`.toLowerCase();
    if (/(mbbs|এমবিবিএস|bds|doctor|medical)/.test(s)) {
      hasMbbs = true;
      maxRank = Math.max(maxRank, 3);
    }
    if (/(masters|msc|m\.sc|ma\b|mba|m\.com|মাস্টার্স|স্নাতকোত্তর|কামিল|kamil)/.test(s)) {
      maxRank = Math.max(maxRank, 4);
    } else if (/(honours|honors|bachelor|bsc|b\.sc|ba\b|bba|bcom|graduate|স্নাতক|ডিগ্রি|ফাজিল|fazil)/.test(s)) {
      maxRank = Math.max(maxRank, 3);
    } else if (/(diploma|ডিপ্লোমা|hsc|এইচএসসি|উচ্চ মাধ্যমিক|আলিম|alim)/.test(s)) {
      maxRank = Math.max(maxRank, 2);
    } else if (/(ssc|এসএসসি|মাধ্যমিক|দাখিল|dakhil)/.test(s)) {
      maxRank = Math.max(maxRank, 1);
    }
  }

  return { maxRank, hasMbbs };
}

export function isDistrictEligible(
  candidateDistrict: string | null | undefined,
  allowedDistrictsRaw: string | null | undefined
): { eligible: boolean; restricted: boolean; reason?: string } {
  const raw = String(allowedDistrictsRaw || '').trim();
  const lower = raw.toLowerCase();
  const isAll =
    !lower ||
    lower.includes('সকল') ||
    lower.includes('সব') ||
    lower.includes('সমগ্র') ||
    lower.includes('all') ||
    lower.includes('64');

  if (isAll) {
    return { eligible: true, restricted: false };
  }

  const candDist = String(candidateDistrict || '').trim().toLowerCase();
  if (!candDist) {
    return {
      eligible: false,
      restricted: true,
      reason: `এই পদে আবেদনের জন্য নির্ধারিত জেলা (${raw}) প্রোফাইলে যুক্ত থাকা প্রয়োজন।`,
    };
  }

  if (!lower.includes(candDist)) {
    return {
      eligible: false,
      restricted: true,
      reason: `আপনার জেলা (${candidateDistrict}) এই পদের অনুমোদিত জেলার (${raw}) তালিকায় নেই।`,
    };
  }

  return { eligible: true, restricted: true };
}

export function evaluatePositionEligibility(
  candidate: {
    dob?: string | null;
    dateOfBirth?: string | null;
    district?: string | null;
    quota?: string | null;
    adminNote?: string | null;
    quotaCertificateUrl?: string | null;
    educations?: Array<{ level?: string | null; examTitle?: string | null; groupMajor?: string | null }>;
    documents?: Array<{ slotType?: string | null; title?: string | null; category?: string | null }>;
  },
  job: {
    title?: string | null;
    titleBn?: string | null;
    deadline?: Date | string | null;
    sourceUrl?: string | null;
    categoryId?: string | null;
    eligibility?: any;
    instructions?: any;
    positions?: any;
    category?: { id?: string | null; slug?: string | null } | null;
  },
  positionIndex = 0,
  options: { requireProfileFields?: boolean } = {}
): PositionEligibilityResult {
  const jobEligibility = (job.eligibility as Record<string, any>) || {};
  const jobInstr = (job.instructions as Record<string, any>) || {};
  const positionsArr = Array.isArray(job.positions) ? (job.positions as any[]) : [];
  const pos = positionsArr[positionIndex] || {};
  const posTitle = String(pos?.title || pos?.name || job.titleBn || job.title || 'নির্ধারিত পদ');

  const reasons: string[] = [];
  let eligible = true;

  // 1. Education check (check position minEducation, job-level minEducation/minEducationLevel, and title/grade fallback)
  const rawPosEdu = String(
    pos?.minEducation || pos?.education || jobEligibility.minEducation || jobEligibility.minEducationLevel || jobEligibility.education || ''
  ).trim();
  const isGenericEdu = !rawPosEdu || /^(বিজ্ঞপ্তি|যেকোনো|any|সকল)/.test(rawPosEdu.toLowerCase());
  const titleAndGradeContext = `${posTitle} ${pos?.grade || ''} ${job.titleBn || ''} ${job.title || ''} ${jobEligibility.grade || ''}`;
  const reqEduText = isGenericEdu ? titleAndGradeContext : `${rawPosEdu} ${posTitle}`;
  let { rank: reqRank, requiresMbbs } = getRequiredEduRank(reqEduText);
  if (
    reqRank === 0 &&
    !requiresMbbs &&
    /(executive|sales\s*&\s*marketing|assistant\s*director|সহকারী\s*পরিচালক|অফিসার|officer|\bacc\b)/i.test(titleAndGradeContext) &&
    !/(ssc|hsc|এসএসসি|এইচএসসি|পিয়ন|অফিস\s*সহায়ক|নিরাপত্তা|গার্ড|মালি|ড্রাইভার)/i.test(titleAndGradeContext)
  ) {
    reqRank = 3;
  }
  const eduProfile = getCandidateEduProfile(candidate.educations || []);

  if (reqRank > 0 || requiresMbbs) {
    if (!candidate.educations || candidate.educations.length === 0) {
      if (options.requireProfileFields) {
        eligible = false;
        reasons.push(`এই পদের জন্য ন্যূনতম শিক্ষাগত যোগ্যতা (${rawPosEdu || posTitle}) প্রোফাইলে যুক্ত করুন।`);
      }
    } else if (requiresMbbs && !eduProfile.hasMbbs) {
      eligible = false;
      reasons.push(`এই পদের জন্য MBBS/মেডিকেল ডিগ্রি প্রয়োজন (${rawPosEdu || posTitle})।`);
    } else if (reqRank > 0 && eduProfile.maxRank < reqRank) {
      eligible = false;
      reasons.push(`এই পদের জন্য ন্যূনতম শিক্ষাগত যোগ্যতা "${rawPosEdu || posTitle}" প্রয়োজন।`);
    }
  }

  // 2. Age check (18-32 or 35 for departmental quota)
  const { minAge, maxAge, isSpecialQuota, isDepartmental } = getCandidateAgeBounds(candidate, jobEligibility, pos);
  const dob = candidate.dob || candidate.dateOfBirth;
  const ageRef = jobEligibility.ageCalculationDate || job.deadline;
  const age = calculateAgeAt(dob, ageRef);

  if (!age) {
    if (options.requireProfileFields) {
      eligible = false;
      reasons.push('বয়স যাচাইয়ের জন্য প্রোফাইলে জন্মতারিখ যুক্ত করুন।');
    }
  } else if (!isAgeWithinBounds(age, minAge, maxAge, !isSpecialQuota && !isDepartmental)) {
    eligible = false;
    reasons.push(`বয়স সীমা ${minAge}-${maxAge} বছর; আপনার বয়স ${age.years} বছর ${age.months} মাস।`);
  }

  // 3. District check (separate jobLocation from eligibleDistricts; PRIVATE jobs default to all districts unless eligibleDistricts is explicitly set)
  const catSlug = String(job.category?.slug || '').toLowerCase();
  const catId = String(job.category?.id || job.categoryId || '').toLowerCase();
  const subChannel = String(jobInstr.submissionChannel || jobEligibility.submissionChannel || '').toLowerCase();
  const extUrl = String(jobInstr.externalApplyUrl || jobEligibility.externalApplyUrl || '');
  const srcUrl = String(job.sourceUrl || '');
  const isPrivateJob =
    String(jobEligibility.jobType || jobInstr.jobType || '').toUpperCase() === 'PRIVATE' ||
    ['private', 'private-jobs', 'cat-private', 'it', 'cat-it', 'ngo', 'ngo-jobs', 'cat-ngo'].includes(catSlug) ||
    ['private', 'private-jobs', 'cat-private', 'it', 'cat-it', 'ngo', 'ngo-jobs', 'cat-ngo'].includes(catId) ||
    ['external', 'assisted', 'email'].includes(subChannel) ||
    Boolean(extUrl) ||
    /bdjobs\.com/i.test(srcUrl);
  const rawEligibleDistricts =
    pos?.eligibleDistricts ||
    jobEligibility.eligibleDistricts ||
    (isPrivateJob ? '' : (pos?.districts || jobEligibility.districts || jobEligibility.district));
  const distCheck = isDistrictEligible(candidate.district, rawEligibleDistricts);
  if (!distCheck.eligible) {
    if (options.requireProfileFields || candidate.district) {
      eligible = false;
      if (distCheck.reason) reasons.push(distCheck.reason);
    }
  }

  return {
    positionIndex,
    title: posTitle,
    minEducation: rawPosEdu || 'বিজ্ঞপ্তি অনুযায়ী',
    minAge,
    maxAge,
    eligible,
    reasons,
  };
}

export function computeProfileCompleteness(candidate: {
  dob?: string | null;
  dateOfBirth?: string | null;
  district?: string | null;
  educations?: any[];
  skills?: any;
  experiences?: any;
  careerPreferences?: any;
}) {
  const candidateDob = candidate.dob || candidate.dateOfBirth;
  const userDistrict = String(candidate.district || '').trim();
  const educations = Array.isArray(candidate.educations) ? candidate.educations : [];
  const skills = Array.isArray(candidate.skills) ? candidate.skills : [];
  const experiences = Array.isArray(candidate.experiences) ? candidate.experiences : [];
  const careerPrefsObj =
    candidate.careerPreferences && typeof candidate.careerPreferences === 'object'
      ? (candidate.careerPreferences as Record<string, any>)
      : {};
  const prefCategories = Array.isArray(careerPrefsObj.preferredCategories || careerPrefsObj.categories)
    ? (careerPrefsObj.preferredCategories || careerPrefsObj.categories)
    : [];

  const missingFieldsBn: string[] = [];
  if (!candidateDob) missingFieldsBn.push('জন্মতারিখ');
  if (educations.length === 0) missingFieldsBn.push('শিক্ষাগত যোগ্যতা');
  if (skills.length === 0) missingFieldsBn.push('স্কিল');
  if (experiences.length === 0) missingFieldsBn.push('অভিজ্ঞতা');
  if (prefCategories.length === 0) missingFieldsBn.push('ক্যারিয়ার পছন্দ');
  if (!userDistrict) missingFieldsBn.push('নিজ জেলা');

  const filledSections = 6 - missingFieldsBn.length;
  const percentage = Math.round((filledSections / 6) * 100);

  return {
    percentage,
    isComplete: percentage >= 80,
    sections: {
      personal: Boolean(candidateDob),
      education: educations.length > 0,
      skills: skills.length > 0,
      experience: experiences.length > 0,
      careerPreferences: prefCategories.length > 0,
      location: Boolean(userDistrict),
    },
    missingFieldsBn,
    recommendationTipBn:
      missingFieldsBn.length > 0
        ? `আরও ভালো ম্যাচের জন্য যুক্ত করুন: ${missingFieldsBn.join(', ')}`
        : 'আপনার প্রোফাইল সম্পূর্ণ',
  };
}
