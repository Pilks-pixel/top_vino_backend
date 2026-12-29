import * as z from "zod/v4";
import prisma from "../lib/prisma.ts";
import type { Requestor } from "../types/requestor.ts";
import type { Prisma } from "../../generated/prisma/client.js";
import { BadRequestError } from "../utils/appError.ts";
import type { StudyQueueQuery } from "../utils/reviewSchema.ts";
import { loadDeck, visibleDeckScope } from "./deckAccess.service.ts";

const DAILY_NEW_CARDS = 10;

const cursorSchema = z.strictObject({
  group: z.enum(["due", "new"]),
  at: z.iso.datetime(),
  id: z.uuid(),
});

function readCursor(encoded: string) {
  try {
    return cursorSchema.parse(
      JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")),
    );
  } catch {
    throw new BadRequestError("Invalid study queue cursor");
  }
}

const prompt = {
  id: true,
  question: true,
  deckId: true,
  deck: { select: { name: true } },
} satisfies Prisma.CardSelect;

async function remainingNewCards(userId: string, timeZone: string, now: Date) {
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
  return Math.max(0, DAILY_NEW_CARDS - used);
}

export async function listStudyQueue(
  requestor: Requestor,
  { deckId, limit = 5, cursor, timeZone }: StudyQueueQuery,
) {
  if (deckId) await loadDeck(requestor, deckId, "read");

  const after = cursor ? readCursor(cursor) : undefined;
  const scope = {
    deckId,
    archivedAt: null,
    type: "basic",
    deck: {
      ...visibleDeckScope(requestor),
      archivedAt: null,
      // Default Study includes direct shares, not discovery of unrelated Public Decks.
      ...(deckId
        ? {}
        : {
            AND: {
              OR: [
                { userId: requestor.id },
                { collaborators: { some: { userId: requestor.id } } },
              ],
            },
          }),
    },
  };
  const now = new Date(Date.now());
  const due =
    after?.group === "new"
      ? []
      : await prisma.userCardProgress.findMany({
          where: {
            userId: requestor.id,
            card: scope,
            nextReviewAt: { lte: now },
            ...(after && {
              OR: [
                { nextReviewAt: { gt: new Date(after.at) } },
                { nextReviewAt: new Date(after.at), cardId: { gt: after.id } },
              ],
            }),
          },
          orderBy: [{ nextReviewAt: "asc" }, { cardId: "asc" }],
          take: limit + 1,
          select: { nextReviewAt: true, card: { select: prompt } },
        });
  const cards = due.map(({ nextReviewAt, card }) => ({
    card,
    group: "due",
    at: nextReviewAt!.toISOString(),
  }));
  if (cards.length <= limit) {
    const remaining = await remainingNewCards(requestor.id, timeZone, now);
    // Take the allowance before applying the cursor so later pages cannot refill it.
    const fresh =
      remaining === 0
        ? []
        : await prisma.card.findMany({
            where: {
              ...scope,
              cardReviews: { none: { userId: requestor.id } },
              userProgress: {
                none: {
                  userId: requestor.id,
                  OR: [
                    { nextReviewAt: { not: null } },
                    { lastReviewedAt: { not: null } },
                  ],
                },
              },
            },
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
            take: remaining,
            select: { ...prompt, createdAt: true },
          });
    for (const { createdAt, ...card } of fresh) {
      const at = createdAt.toISOString();
      if (
        after?.group !== "new" ||
        at > after.at ||
        (at === after.at && card.id > after.id)
      ) {
        cards.push({ card, group: "new", at });
      }
    }
  }
  const last = cards[limit - 1];
  return {
    cards: cards.slice(0, limit).map(({ card: { deck, ...card } }) => ({
      ...card,
      deckName: deck.name,
    })),
    hasStudyMaterial:
      cards.length > 0 ||
      Boolean(
        await prisma.card.findFirst({
          where: scope,
          select: { id: true },
        }),
      ),
    nextCursor:
      cards.length > limit
        ? Buffer.from(
            JSON.stringify({
              group: last.group,
              at: last.at,
              id: last.card.id,
            }),
          ).toString("base64url")
        : null,
  };
}
