/**
 * Canonical Bangladesh Division <-> District lookup helpers.
 * Keeps `division` consistent with `district` across registration, profile updates, and admin edits.
 */

interface DivisionGroup {
  en: string;
  bn: string;
  districts: Array<{ aliases: string[] }>;
}

const BD_LOCATION_GROUPS: DivisionGroup[] = [
  {
    en: 'DHAKA',
    bn: 'ঢাকা',
    districts: [
      { aliases: ['dhaka', 'ঢাকা'] },
      { aliases: ['gazipur', 'গাজীপুর'] },
      { aliases: ['narayanganj', 'নারায়ণগঞ্জ', 'নারায়ণগঞ্জ'] },
      { aliases: ['narsingdi', 'নরসিংদী'] },
      { aliases: ['munshiganj', 'মুন্সীগঞ্জ', 'মুন্সিগঞ্জ'] },
      { aliases: ['manikganj', 'মানিকগঞ্জ'] },
      { aliases: ['tangail', 'টাঙ্গাইল'] },
      { aliases: ['kishoreganj', 'কিশোরগঞ্জ'] },
      { aliases: ['faridpur', 'ফরিদপুর'] },
      { aliases: ['madaripur', 'মাদারীপুর'] },
      { aliases: ['shariatpur', 'শরীয়তপুর', 'শরীয়তপুর'] },
      { aliases: ['gopalganj', 'গোপালগঞ্জ'] },
      { aliases: ['rajbari', 'রাজবাড়ী', 'রাজবাড়ী'] },
    ],
  },
  {
    en: 'CHATTOGRAM',
    bn: 'চট্টগ্রাম',
    districts: [
      { aliases: ['chattogram', 'chittagong', 'ctg', 'চট্টগ্রাম'] },
      { aliases: ['coxs bazar', "cox's bazar", 'coxsbazar', 'কক্সবাজার'] },
      { aliases: ['cumilla', 'comilla', 'কুমিল্লা'] },
      { aliases: ['feni', 'ফেনী'] },
      { aliases: ['brahmanbaria', 'b.baria', 'ব্রাহ্মণবাড়িয়া', 'ব্রাহ্মণবাড়িয়া'] },
      { aliases: ['chandpur', 'চাঁদপুর'] },
      { aliases: ['lakshmipur', 'laxmipur', 'লক্ষ্মীপুর'] },
      { aliases: ['noakhali', 'নোয়াখালী', 'নোয়াখালী'] },
      { aliases: ['bandarban', 'বান্দরবান'] },
      { aliases: ['rangamati', 'রাঙ্গামাটি', 'রাঙামাটি'] },
      { aliases: ['khagrachari', 'khagrachhari', 'খাগড়াছড়ি', 'খাগড়াছড়ি'] },
    ],
  },
  {
    en: 'RAJSHAHI',
    bn: 'রাজশাহী',
    districts: [
      { aliases: ['rajshahi', 'রাজশাহী'] },
      { aliases: ['bogura', 'bogra', 'বগুড়া', 'বগুড়া'] },
      { aliases: ['pabna', 'পাবনা'] },
      { aliases: ['sirajganj', 'সিরাজগঞ্জ'] },
      { aliases: ['naogaon', 'নওগাঁ'] },
      { aliases: ['chapainawabganj', 'nawabganj', 'চাঁপাইনবাবগঞ্জ'] },
      { aliases: ['natore', 'নাটোর'] },
      { aliases: ['joypurhat', 'জয়পুরহাট', 'জয়পুরহাট'] },
    ],
  },
  {
    en: 'KHULNA',
    bn: 'খুলনা',
    districts: [
      { aliases: ['khulna', 'খুলনা'] },
      { aliases: ['jashore', 'jessore', 'যশোর'] },
      { aliases: ['kushtia', 'কুষ্টিয়া', 'কুষ্টিয়া'] },
      { aliases: ['jhenaidah', 'ঝিনাইদহ'] },
      { aliases: ['satkhira', 'সাতক্ষীরা'] },
      { aliases: ['bagerhat', 'বাগেরহাট'] },
      { aliases: ['chuadanga', 'চুয়াডাঙ্গা', 'চুয়াডাঙ্গা'] },
      { aliases: ['meherpur', 'মেহেরপুর'] },
      { aliases: ['magura', 'মাগুরা'] },
      { aliases: ['narail', 'নড়াইল', 'নড়াইল'] },
    ],
  },
  {
    en: 'BARISHAL',
    bn: 'বরিশাল',
    districts: [
      { aliases: ['barishal', 'barisal', 'বরিশাল'] },
      { aliases: ['patuakhali', 'পটুয়াখালী', 'পটুয়াখালী'] },
      { aliases: ['bhola', 'ভোলা'] },
      { aliases: ['pirojpur', 'পিরোজপুর'] },
      { aliases: ['barguna', 'বরগুনা'] },
      { aliases: ['jhalokathi', 'jhalakathi', 'ঝালকাঠি'] },
    ],
  },
  {
    en: 'SYLHET',
    bn: 'সিলেট',
    districts: [
      { aliases: ['sylhet', 'সিলেট'] },
      { aliases: ['moulvibazar', 'maulvibazar', 'মৌলভীবাজার'] },
      { aliases: ['habiganj', 'হবিগঞ্জ'] },
      { aliases: ['sunamganj', 'সুনামগঞ্জ'] },
    ],
  },
  {
    en: 'RANGPUR',
    bn: 'রংপুর',
    districts: [
      { aliases: ['rangpur', 'রংপুর'] },
      { aliases: ['dinajpur', 'দিনাজপুর'] },
      { aliases: ['kurigram', 'কুড়িগ্রাম', 'কুড়িগ্রাম'] },
      { aliases: ['gaibandha', 'গাইবান্ধা'] },
      { aliases: ['nilphamari', 'নীলফামারী'] },
      { aliases: ['panchagarh', 'পঞ্চগড়', 'পঞ্চগড়'] },
      { aliases: ['thakurgaon', 'ঠাকুরগাঁও'] },
      { aliases: ['lalmonirhat', 'লালমনিরহাট'] },
    ],
  },
  {
    en: 'MYMENSINGH',
    bn: 'ময়মনসিংহ',
    districts: [
      { aliases: ['mymensingh', 'ময়মনসিংহ', 'ময়মনসিংহ'] },
      { aliases: ['jamalpur', 'জামালপুর'] },
      { aliases: ['netrokona', 'netrakona', 'নেত্রকোণা', 'নেত্রকোনা'] },
      { aliases: ['sherpur', 'শেরপুর'] },
    ],
  },
];

function findDivisionGroupForDistrict(district?: string | null): DivisionGroup | null {
  const clean = String(district || '').trim().toLowerCase();
  if (!clean) return null;
  for (const group of BD_LOCATION_GROUPS) {
    for (const d of group.districts) {
      if (d.aliases.some((alias) => clean === alias || clean.includes(alias))) {
        return group;
      }
    }
  }
  return null;
}

/**
 * Resolves the authoritative division for a candidate's district.
 * If an explicit division matches the district's division (EN or BN), keeps it;
 * otherwise derives the matching Bengali division name so non-Dhaka districts never stick with 'ঢাকা'.
 */
export function resolveDivisionForDistrict(
  district?: string | null,
  explicitDivision?: string | null,
): string {
  const matched = findDivisionGroupForDistrict(district);
  const trimmedExplicit = String(explicitDivision || '').trim();

  if (matched) {
    if (trimmedExplicit) {
      const lowExp = trimmedExplicit.toLowerCase();
      if (
        lowExp === matched.en.toLowerCase() ||
        lowExp === matched.bn.toLowerCase() ||
        lowExp.includes(matched.en.toLowerCase()) ||
        trimmedExplicit.includes(matched.bn)
      ) {
        return trimmedExplicit;
      }
    }
    return matched.bn;
  }

  return trimmedExplicit || 'ঢাকা';
}
