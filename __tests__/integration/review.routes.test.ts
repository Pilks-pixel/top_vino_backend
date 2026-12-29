/**
 * Integration tests: review routes
 */
import * as dotenv from "dotenv";
dotenv.config({ path: ".env.test" });

import { jest } from "@jest/globals";

// Mock auth BEFORE importing app
jest.unstable_mockModule("../../src/lib/auth.ts", () => ({
  auth: {
    api: { getSession: jest.fn() },
    handler: jest.fn(),
  },
}));

const request = (await import("supertest")).default;
const { auth } = await import("../../src/lib/auth.ts");
const { app } = await import("../setup/testApp.ts");
const { cleanDb, disconnectDb, testPrisma } = await import(
  "../setup/testDb.ts"
);
const {
  createTestUser,
  createTestDeck,
  createTestCard,
  createTestDeckCollaborator,
  createTestProgress,
} = await import("../setup/factories.ts");
const { ReviewSubmitResponse, DueCardsResponse, ProgressResponse } =
  await import("../../src/utils/responseSchema.ts");

let testUser: { id: string; email: string; subscriptionType: string };

beforeEach(async () => {
  await cleanDb();
  testUser = await createTestUser();
  (
    auth.api.getSession as unknown as ReturnType<typeof jest.fn>
  ).mockResolvedValue({
    user: {
      id: testUser.id,
      email: testUser.email,
      subscriptionType: "FREE",
    },
    session: {},
  });
});

afterAll(async () => disconnectDb());

describe("GET /review/queue", () => {
  it("only returns the selected deck's prompts and denies inaccessible private decks", async () => {
    const own = await createTestDeck(testUser.id);
    const other = await createTestUser();
    const privateDeck = await createTestDeck(other.id);
    const publicDeck = await createTestDeck(other.id, { isPublic: true });
    const ownCard = await createTestCard(own.id, { question: "Own prompt" });
    await createTestCard(privateDeck.id, { question: "Hidden prompt" });
    const publicCard = await createTestCard(publicDeck.id);

    const queue = (deckId?: string) =>
      request(app)
        .get("/review/queue")
        .query({
          timeZone: "Europe/Rome",
          ...(deckId && { deckId }),
        });

    const selected = await queue(own.id);
    expect(selected.status).toBe(200);
    expect(selected.body.data).toEqual({
      cards: [
        {
          id: ownCard.id,
          deckId: own.id,
          deckName: own.name,
          question: "Own prompt",
        },
      ],
      nextCursor: null,
      hasStudyMaterial: true,
    });
    expect((await queue(privateDeck.id)).status).toBe(403);
    expect((await queue(publicDeck.id)).body.data.cards[0].id).toBe(
      publicCard.id,
    );
    expect(
      (await queue()).body.data.cards.map((card: { id: string }) => card.id),
    ).toEqual([ownCard.id]);
  });

  it("counts a Deck shared with the learner as study material only after a Viewer grant", async () => {
    const owner = await createTestUser();
    const deck = await createTestDeck(owner.id);
    const card = await createTestCard(deck.id);
    const queue = () =>
      request(app).get("/review/queue").query({ timeZone: "UTC" }).expect(200);

    expect((await queue()).body.data).toEqual({
      cards: [],
      nextCursor: null,
      hasStudyMaterial: false,
    });

    await createTestDeckCollaborator(deck.id, testUser.id);

    expect((await queue()).body.data).toEqual({
      cards: [
        {
          id: card.id,
          deckId: deck.id,
          deckName: deck.name,
          question: card.question,
        },
      ],
      nextCursor: null,
      hasStudyMaterial: true,
    });
  });

  it("uses each learner's own progress when studying a shared deck", async () => {
    const owner = await createTestUser();
    const deck = await createTestDeck(owner.id);
    const ownerReviewed = await createTestCard(deck.id);
    const viewerReviewed = await createTestCard(deck.id);
    const future = new Date("2100-01-01T00:00:00Z");
    await createTestProgress(owner.id, ownerReviewed.id, {
      nextReviewAt: future,
    });
    await createTestProgress(testUser.id, viewerReviewed.id, {
      nextReviewAt: future,
    });

    const queue = () =>
      request(app)
        .get("/review/queue")
        .query({ deckId: deck.id, timeZone: "UTC" });

    await queue().expect(403);
    await createTestDeckCollaborator(deck.id, testUser.id);
    const viewerQueue = await queue().expect(200);
    expect(
      viewerQueue.body.data.cards.map((card: { id: string }) => card.id),
    ).toEqual([ownerReviewed.id]);

    (
      auth.api.getSession as unknown as ReturnType<typeof jest.fn>
    ).mockResolvedValue({
      user: {
        id: owner.id,
        email: owner.email,
        subscriptionType: "FREE",
      },
      session: {},
    });
    const ownerQueue = await queue().expect(200);
    expect(
      ownerQueue.body.data.cards.map((card: { id: string }) => card.id),
    ).toEqual([viewerReviewed.id]);
  });

  it("paginates oldest Due Cards first with stable ties, then New Cards, omitting future and non-Basic cards", async () => {
    const deck = await createTestDeck(testUser.id);
    async function card(order: number, createdAt = "2024-01-02T00:00:00Z") {
      return testPrisma.card.create({
        data: {
          id: `c36db148-a1f9-4bfc-b252-${String(order).padStart(12, "0")}`,
          deckId: deck.id,
          question: `Prompt ${order}`,
          correctAnswer: "Answer",
          createdAt: new Date(createdAt),
        },
      });
    }

    const [
      laterTie,
      earliest,
      earlierTie,
      freshTie2,
      freshTie1,
      firstFresh,
      future,
    ] = await Promise.all([
      card(3),
      card(5),
      card(2),
      card(9),
      card(8),
      card(10, "2024-01-01T00:00:00Z"),
      card(1),
    ]);
    await createTestCard(deck.id, { type: "cloze" });
    for (const [due, date] of [
      [laterTie, "2024-01-02T00:00:00Z"],
      [earlierTie, "2024-01-02T00:00:00Z"],
      [earliest, "2024-01-01T00:00:00Z"],
      [future, "2100-01-01T00:00:00Z"],
    ] as const) {
      await createTestProgress(testUser.id, due.id, {
        nextReviewAt: new Date(date),
      });
    }

    let cursor: string | undefined;
    for (const pair of [
      [earliest, earlierTie],
      [laterTie, firstFresh],
      [freshTie1, freshTie2],
    ]) {
      const page = await request(app)
        .get("/review/queue")
        .query({
          deckId: deck.id,
          timeZone: "UTC",
          limit: 2,
          ...(cursor && { cursor }),
        });
      expect(page.status).toBe(200);
      expect(
        page.body.data.cards.map((entry: { id: string }) => entry.id),
      ).toEqual(pair.map(entry => entry.id));
      cursor = page.body.data.nextCursor;
      if (pair[0] !== freshTie1) expect(cursor).toEqual(expect.any(String));
    }
    expect(cursor).toBeNull();
  });

  it("limits New Cards across all pages to the daily allowance", async () => {
    const deck = await createTestDeck(testUser.id);
    const cards = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        testPrisma.card.create({
          data: {
            deckId: deck.id,
            question: `Prompt ${index}`,
            correctAnswer: "Answer",
            createdAt: new Date(Date.UTC(2024, 0, 1, 0, 0, index)),
          },
        }),
      ),
    );

    let cursor: string | undefined;
    for (let pageIndex = 0; pageIndex < 4; pageIndex++) {
      const { body } = await request(app)
        .get("/review/queue")
        .query({
          deckId: deck.id,
          timeZone: "UTC",
          limit: 3,
          ...(cursor && { cursor }),
        })
        .expect(200);
      expect(body.data.cards.map((card: { id: string }) => card.id)).toEqual(
        cards
          .slice(pageIndex * 3, Math.min((pageIndex + 1) * 3, 10))
          .map(card => card.id),
      );
      cursor = body.data.nextCursor;
      if (pageIndex < 3) expect(cursor).toEqual(expect.any(String));
    }
    expect(cursor).toBeNull();
  });

  it("returns Due Cards after the daily New Card allowance is exhausted", async () => {
    const now = jest
      .spyOn(Date, "now")
      .mockReturnValue(Date.parse("2026-03-08T12:00:00Z"));
    try {
      const deck = await createTestDeck(testUser.id);
      const reviewedDeck = await createTestDeck(testUser.id);
      const due = await createTestCard(deck.id);
      await createTestCard(deck.id);
      await createTestProgress(testUser.id, due.id, {
        nextReviewAt: new Date("2026-03-08T11:00:00Z"),
      });
      const reviewed = await Promise.all(
        Array.from({ length: 10 }, () => createTestCard(reviewedDeck.id)),
      );
      await testPrisma.userCardReview.createMany({
        data: reviewed.map(card => ({
          userId: testUser.id,
          cardId: card.id,
          quality: 4,
          reviewedAt: new Date("2026-03-08T11:30:00Z"),
        })),
      });

      const { body } = await request(app)
        .get("/review/queue")
        .query({ deckId: deck.id, timeZone: "UTC" })
        .expect(200);
      expect(body.data.cards.map((card: { id: string }) => card.id)).toEqual([
        due.id,
      ]);
      expect(body.data.nextCursor).toBeNull();
    } finally {
      now.mockRestore();
    }
  });

  it.each([
    {
      timeZone: "America/Los_Angeles",
      nowAt: "2026-03-08T09:30:00Z",
      boundaryReview: "2026-03-08T07:59:59Z",
      todayReview: "2026-03-08T08:00:00Z",
      remaining: 1,
    },
    {
      timeZone: "America/Havana",
      nowAt: "2026-11-01T07:30:00Z",
      boundaryReview: "2026-11-01T04:30:00Z",
      todayReview: "2026-11-01T05:30:00Z",
      remaining: 0,
    },
  ])(
    "counts first Reviews across decks without spending allowance on reads ($timeZone)",
    async ({ timeZone, nowAt, boundaryReview, todayReview, remaining }) => {
      const now = jest.spyOn(Date, "now").mockReturnValue(Date.parse(nowAt));
      try {
        const deck = await createTestDeck(testUser.id);
        const alreadyStudiedDeck = await createTestDeck(testUser.id);
        await Promise.all([createTestCard(deck.id), createTestCard(deck.id)]);

        for (let index = 0; index < 11; index++) {
          const card = await createTestCard(alreadyStudiedDeck.id);
          const midnightBoundary = index === 9;
          const repeat = index === 10;
          if (repeat) {
            await testPrisma.userCardReview.create({
              data: {
                userId: testUser.id,
                cardId: card.id,
                quality: 4,
                reviewedAt: new Date("2026-03-06T09:00:00Z"),
              },
            });
          }
          await testPrisma.userCardReview.create({
            data: {
              userId: testUser.id,
              cardId: card.id,
              quality: 0,
              reviewedAt: new Date(
                midnightBoundary ? boundaryReview : todayReview,
              ),
            },
          });
        }

        const queue = (timeZone: string) =>
          request(app)
            .get("/review/queue")
            .query({ deckId: deck.id, timeZone, limit: 1 });
        expect((await queue("UTC")).body.data).toEqual({
          cards: [],
          nextCursor: null,
          hasStudyMaterial: true,
        });
        const firstLook = await queue(timeZone);
        expect(firstLook.status).toBe(200);
        expect(firstLook.body.data.cards).toHaveLength(remaining);
        expect(firstLook.body.data.nextCursor).toBeNull();
        await request(app).get(`/deck/${deck.id}`).expect(200);
        expect((await queue(timeZone)).body).toEqual(firstLook.body);
      } finally {
        now.mockRestore();
      }
    },
  );

  it("omits archived cards and cards in archived decks from study material", async () => {
    const activeDeck = await createTestDeck(testUser.id);
    const archivedDeck = await createTestDeck(testUser.id);
    const archivedCard = await createTestCard(activeDeck.id);
    await createTestCard(archivedDeck.id);
    await createTestProgress(testUser.id, archivedCard.id);
    await testPrisma.card.update({
      where: { id: archivedCard.id },
      data: { archivedAt: new Date() },
    });
    await testPrisma.deck.update({
      where: { id: archivedDeck.id },
      data: { archivedAt: new Date() },
    });

    for (const deckId of [undefined, activeDeck.id, archivedDeck.id]) {
      const { body } = await request(app)
        .get("/review/queue")
        .query({
          timeZone: "UTC",
          ...(deckId && { deckId }),
        })
        .expect(200);
      expect(body.data).toEqual({
        cards: [],
        nextCursor: null,
        hasStudyMaterial: false,
      });
    }
  });

  it.each([
    {},
    { timeZone: "Mars/Olympus" },
    { timeZone: "+01:00" },
    { timeZone: "UTC", limit: 51 },
    { timeZone: "UTC", cursor: "invalid-token" },
  ])("rejects an invalid queue request (%j)", async query => {
    await request(app).get("/review/queue").query(query).expect(400);
  });

  it("requires a signed-in learner", async () => {
    (
      auth.api.getSession as unknown as ReturnType<typeof jest.fn>
    ).mockResolvedValueOnce(null);

    await request(app)
      .get("/review/queue")
      .query({ timeZone: "UTC" })
      .expect(401);
  });
});

// ─── POST /review ─────────────────────────────────────────────────────────────

describe("POST /review", () => {
  it("creates a review and returns 201", async () => {
    const deck = await createTestDeck(testUser.id);
    const card = await createTestCard(deck.id);

    const res = await request(app).post("/review").send({
      cardId: card.id,
      quality: 4,
    });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    ReviewSubmitResponse.parse(res.body);
    expect(res.body.data.review).toBeDefined();
    expect(res.body.data.progress).toBeDefined();
  });

  it("returns 404 when card does not exist", async () => {
    const res = await request(app).post("/review").send({
      cardId: "00000000-0000-0000-0000-000000000000",
      quality: 3,
    });
    expect(res.status).toBe(404);
  });

  it("returns 400 when quality is out of range", async () => {
    const deck = await createTestDeck(testUser.id);
    const card = await createTestCard(deck.id);

    const res = await request(app).post("/review").send({
      cardId: card.id,
      quality: 10,
    });

    expect(res.status).toBe(400);
  });

  it("returns 400 when required fields are missing", async () => {
    const res = await request(app).post("/review").send({ quality: 3 });
    expect(res.status).toBe(400);
  });

  it("returns 401 when unauthenticated", async () => {
    (
      auth.api.getSession as unknown as ReturnType<typeof jest.fn>
    ).mockResolvedValueOnce(null);

    const res = await request(app).post("/review").send({
      cardId: "00000000-0000-0000-0000-000000000000",
      quality: 3,
    });

    expect(res.status).toBe(401);
  });

  it("returns 403 when card belongs to an inaccessible private deck", async () => {
    const otherUser = await createTestUser();
    const deck = await createTestDeck(otherUser.id, { isPublic: false });
    const card = await createTestCard(deck.id);
    const res = await request(app)
      .post("/review")
      .send({ cardId: card.id, quality: 3 });
    expect(res.status).toBe(403);
  });

  it("returns 201 when studying a public deck's card", async () => {
    const otherUser = await createTestUser();
    const deck = await createTestDeck(otherUser.id, { isPublic: true });
    const card = await createTestCard(deck.id);
    const res = await request(app)
      .post("/review")
      .send({ cardId: card.id, quality: 4 });
    expect(res.status).toBe(201);
    ReviewSubmitResponse.parse(res.body);
    expect(res.body.data.review).toBeDefined();
  });
});

describe("multi-review sequence", () => {
  it("follows SM-2 interval progression across five successful reviews", async () => {
    const dayMs = 24 * 60 * 60 * 1000;
    const expectedIntervals = [1, 6, 15, 38, 95];

    const deck = await createTestDeck(testUser.id);
    const card = await createTestCard(deck.id);

    for (const expectedDays of expectedIntervals) {
      const requestStart = Date.now();
      const res = await request(app).post("/review").send({
        cardId: card.id,
        quality: 4,
      });

      expect(res.status).toBe(201);
      const nextReviewAt = new Date(
        res.body.data.progress.nextReviewAt,
      ).getTime();
      const deltaMs = nextReviewAt - requestStart;
      const expectedMs = expectedDays * dayMs;

      expect(Math.abs(deltaMs - expectedMs)).toBeLessThanOrEqual(dayMs);
    }
  });
});

// ─── GET /review/due?userId= ──────────────────────────────────────────────────

describe("GET /review/due", () => {
  it("returns only due cards when some are due and some are not", async () => {
    const deck = await createTestDeck(testUser.id);
    const dueCard = await createTestCard(deck.id);
    const notDueCard = await createTestCard(deck.id);
    await createTestCard(deck.id); // no progress record — never due

    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);

    await createTestProgress(testUser.id, dueCard.id, {
      nextReviewAt: yesterday,
    });
    await createTestProgress(testUser.id, notDueCard.id, {
      nextReviewAt: tomorrow,
    });

    const res = await request(app).get("/review/due");

    expect(res.status).toBe(200);
    DueCardsResponse.parse(res.body);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].id).toBe(dueCard.id);
  });

  it("excludes cards from decks that are no longer accessible", async () => {
    const otherUser = await createTestUser();
    const privateDeck = await createTestDeck(otherUser.id, { isPublic: false });
    const card = await createTestCard(privateDeck.id);
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
    await createTestProgress(testUser.id, card.id, { nextReviewAt: yesterday });
    const res = await request(app).get("/review/due");
    expect(res.status).toBe(200);
    DueCardsResponse.parse(res.body);
    expect(res.body.data).toHaveLength(0);
  });

  it("returns 401 when unauthenticated", async () => {
    (
      auth.api.getSession as unknown as ReturnType<typeof jest.fn>
    ).mockResolvedValueOnce(null);

    const res = await request(app).get("/review/due");

    expect(res.status).toBe(401);
  });
});

// ─── GET /review/progress/:cardId ─────────────────────────────────────────────

describe("GET /review/progress/:cardId", () => {
  it("returns progress for a user+card pair", async () => {
    const deck = await createTestDeck(testUser.id);
    const card = await createTestCard(deck.id);

    await request(app).post("/review").send({ cardId: card.id, quality: 4 });

    const res = await request(app).get(`/review/progress/${card.id}`);

    expect(res.status).toBe(200);
    ProgressResponse.parse(res.body);
    expect(res.body.data.userId).toBe(testUser.id);
    expect(res.body.data.cardId).toBe(card.id);
  });

  it("returns 403 when card belongs to an inaccessible private deck", async () => {
    const otherUser = await createTestUser();
    const deck = await createTestDeck(otherUser.id, { isPublic: false });
    const card = await createTestCard(deck.id);
    const res = await request(app).get(`/review/progress/${card.id}`);
    expect(res.status).toBe(403);
  });

  it("returns 404 when progress does not exist", async () => {
    const res = await request(app).get(
      "/review/progress/00000000-0000-0000-0000-000000000000",
    );

    expect(res.status).toBe(404);
  });

  it("returns 400 with the validation envelope when cardId is not a UUID", async () => {
    const res = await request(app).get("/review/progress/not-a-uuid");

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      success: false,
      status: "error",
      statusCode: 400,
      message: "Validation failed",
    });
    expect(res.body.details).toBeDefined();
  });

  it("returns 401 when unauthenticated", async () => {
    const deck = await createTestDeck(testUser.id);
    const card = await createTestCard(deck.id);
    (
      auth.api.getSession as unknown as ReturnType<typeof jest.fn>
    ).mockResolvedValueOnce(null);

    const res = await request(app).get(`/review/progress/${card.id}`);

    expect(res.status).toBe(401);
  });
});
