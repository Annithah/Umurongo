import { PrismaClient } from '@prisma/client';
import { seedDemo } from '../src/seed-data';

const prisma = new PrismaClient();

seedDemo(prisma)
  .then(async (r) => {
    const counts = {
      facilities: await prisma.hospital.count(),
      departments: await prisma.department.count(),
      staff: await prisma.staff.count(),
      journeys: await prisma.journey.count(),
      referrals: await prisma.referral.count(),
      tickets: await prisma.ticket.count(),
    };
    console.log('Seeded Centre de Sante Demo and District Hospital Demo (invented data):', counts);
    console.log(`Referral on its way to the hospital: journey code ${r.expectedReferralCode}`);
  })
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
