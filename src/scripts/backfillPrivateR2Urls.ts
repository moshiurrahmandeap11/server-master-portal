import 'dotenv/config';
import { prisma } from '../app/lib/prisma';
import { runPrivateR2Backfill } from '../app/utils/r2Backfill';

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  console.log(`[backfillPrivateR2Urls] Starting (dryRun=${dryRun})...`);
  const result = await runPrivateR2Backfill(dryRun);
  console.log('[backfillPrivateR2Urls] Summary:', JSON.stringify(result, null, 2));
  await prisma.$disconnect();
}

main().catch((err) => {
  console.error('[backfillPrivateR2Urls] Error:', err);
  process.exit(1);
});
