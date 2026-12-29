import type { Prisma } from "../../generated/prisma/client.js";
import prisma from "../lib/prisma.ts";
import type {
  ReviewCreateInput,
  ProgressUpsertInput,
} from "../utils/reviewSchema.ts";

export async function createReview(data: ReviewCreateInput) {
  return prisma.userCardReview.create({ data });
}

export async function getDueCards(
  userId: string,
  deckScope: Prisma.DeckWhereInput,
) {
  const now = new Date();
  return prisma.card.findMany({
    where: {
      deck: deckScope,
      userProgress: {
        some: {
          userId,
          nextReviewAt: { lte: now },
        },
      },
    },
  });
}

export async function getCardProgress(userId: string, cardId: string) {
  return prisma.userCardProgress.findUnique({
    where: { userId_cardId: { userId, cardId } },
  });
}

export async function upsertCardProgress(data: ProgressUpsertInput) {
  const { userId, cardId, ...rest } = data;
  return prisma.userCardProgress.upsert({
    where: { userId_cardId: { userId, cardId } },
    update: rest,
    create: { userId, cardId, ...rest },
  });
}

const studyQueuePromptSelect = {
  id: true,
  question: true,
  deckId: true,
  deck: { select: { name: true } },
} satisfies Prisma.CardSelect;

export async function countFirstReviewsForLocalDate(
  userId: string,
  timeZone: string,
  now: Date,
) {
  // Bound the indexed scan, then compare local dates for exactness even when
  // a daylight-saving transition repeats midnight.
  const zone = new Intl.DateTimeFormat("en", { timeZone }).resolvedOptions()
    .timeZone;
  const [{ used }] = await prisma.$queryRaw<{ used: number }[]>`
    SELECT count(*)::int AS used
    FROM "UserCardReview" review
    WHERE review."userId" = ${userId}
      AND review."reviewedAt" BETWEEN
        (${now}::timestamptz AT TIME ZONE 'UTC') - interval '48 hours'
        AND (${now}::timestamptz AT TIME ZONE 'UTC')
      AND ((review."reviewedAt" AT TIME ZONE 'UTC') AT TIME ZONE ${zone})::date
        = (${now}::timestamptz AT TIME ZONE ${zone})::date
      AND NOT EXISTS (
        SELECT 1 FROM "UserCardReview" previous
        WHERE previous."userId" = review."userId"
          AND previous."cardId" = review."cardId"
          AND previous."reviewedAt" < review."reviewedAt"
      )
  `;
  return used;
}

export async function getStudyQueueDueCards(
  userId: string,
  cardScope: Prisma.CardWhereInput,
  now: Date,
  take: number,
  after?: { at: Date; cardId: string },
) {
  return prisma.userCardProgress.findMany({
    where: {
      userId,
      card: cardScope,
      nextReviewAt: { lte: now },
      ...(after && {
        OR: [
          { nextReviewAt: { gt: after.at } },
          { nextReviewAt: after.at, cardId: { gt: after.cardId } },
        ],
      }),
    },
    orderBy: [{ nextReviewAt: "asc" }, { cardId: "asc" }],
    take,
    select: { nextReviewAt: true, card: { select: studyQueuePromptSelect } },
  });
}

export async function getStudyQueueNewCards(
  userId: string,
  cardScope: Prisma.CardWhereInput,
  take: number,
) {
  return prisma.card.findMany({
    where: {
      ...cardScope,
      cardReviews: { none: { userId } },
      userProgress: {
        none: {
          userId,
          OR: [
            { nextReviewAt: { not: null } },
            { lastReviewedAt: { not: null } },
          ],
        },
      },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take,
    select: { ...studyQueuePromptSelect, createdAt: true },
  });
}

export async function hasStudyQueueCard(cardScope: Prisma.CardWhereInput) {
  const card = await prisma.card.findFirst({
    where: cardScope,
    select: { id: true },
  });
  return Boolean(card);
}
