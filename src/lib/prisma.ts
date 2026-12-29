import { PrismaClient } from "../../generated/prisma/client.js";

const database = new URL(process.env.DATABASE_URL!);
for (const [key, value] of Object.entries({
  connection_limit: "5",
  connect_timeout: "15",
  pool_timeout: "10",
})) {
  if (!database.searchParams.has(key)) database.searchParams.set(key, value);
}

const options = {
  datasourceUrl: database.href,
  // Archive state is used by the queue but is not part of existing API responses.
  omit: { deck: { archivedAt: true }, card: { archivedAt: true } } as const,
};
const prisma = new PrismaClient<typeof options>(options);

export async function disconnectPrisma(): Promise<void> {
  await prisma.$disconnect();
}

export default prisma;
