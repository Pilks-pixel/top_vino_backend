import * as z from "zod/v4";
import type { Prisma } from "../../generated/prisma/client.js";
import {
  countFirstReviewsForLocalDate,
  getStudyQueueDueCards,
  getStudyQueueNewCards,
  hasStudyQueueCard,
} from "../model/reviewModel.ts";
import type { Requestor } from "../types/requestor.ts";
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

async function remainingNewCards(userId: string, timeZone: string, now: Date) {
  const used = await countFirstReviewsForLocalDate(userId, timeZone, now);
  return Math.max(0, DAILY_NEW_CARDS - used);
}

export async function listStudyQueue(
  requestor: Requestor,
  { deckId, limit = 5, cursor, timeZone }: StudyQueueQuery,
) {
  if (deckId) await loadDeck(requestor, deckId, "read");

  const after = cursor ? readCursor(cursor) : undefined;

  // Scope filters cards based on deck visibility, type, and archival status.
  const scope: Prisma.CardWhereInput = {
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
      : await getStudyQueueDueCards(
          requestor.id,
          scope,
          now,
          limit + 1,
          after && { at: new Date(after.at), cardId: after.id },
        );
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
        : await getStudyQueueNewCards(requestor.id, scope, remaining);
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
    hasStudyMaterial: cards.length > 0 || (await hasStudyQueueCard(scope)),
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
