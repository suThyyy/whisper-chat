import { PrismaClient } from '@prisma/client';

const rawEmail = process.argv[2];
if (!rawEmail || rawEmail === '--help' || rawEmail === '-h') {
  console.error('Usage: node server/scripts/make-admin.mjs <email>');
  process.exit(rawEmail ? 0 : 1);
}

const normalizedEmail = rawEmail.trim().toLowerCase();
if (!normalizedEmail.includes('@') || normalizedEmail.length > 254) {
  console.error('Invalid email address');
  process.exit(1);
}

const prisma = new PrismaClient();
try {
  const user = await prisma.user.findUnique({
    where: { normalizedEmail },
    select: { id: true, globalRole: true, deletedAt: true, disabledAt: true }
  });
  if (!user || user.deletedAt !== null) {
    console.error('User not found');
    process.exit(1);
  }
  if (user.disabledAt !== null) {
    console.error('Cannot promote a disabled user');
    process.exit(1);
  }
  if (user.globalRole === 'ADMIN') {
    console.log(`User ${user.id} is already ADMIN`);
    process.exit(0);
  }
  await prisma.user.update({
    where: { id: user.id },
    data: { globalRole: 'ADMIN' }
  });
  console.log(`Promoted user ${user.id} to ADMIN`);
} finally {
  await prisma.$disconnect();
}
