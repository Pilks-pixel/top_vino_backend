import * as z from "zod/v4";
import { UserIdSchema } from "./userSchema.ts";

export const StudyQueueQuerySchema = z
  .object({
    deckId: z.uuid().optional(),
    cursor: z
      .string()
      .max(256)
      .regex(/^[A-Za-z0-9_-]+$/)
      .optional(),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(50)
      .meta({ default: 5 })
      .optional(),
    timeZone: z
      .string()
      .max(100)
      .refine(
        timeZone => {
          if (!/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(timeZone)) return false;
          try {
            new Intl.DateTimeFormat("en", { timeZone });
            return true;
          } catch {
            return false;
          }
        },
        { message: "Use a valid IANA timezone, such as Europe/Rome." },
      ),
  })
  .meta({ id: "StudyQueueQuery" });

export type StudyQueueQuery = z.infer<typeof StudyQueueQuerySchema>;

export const ReviewCreateSchema = z.object({
  userId: UserIdSchema,
  cardId: z.string().min(1, "cardId is required"),
  quality: z.number().int().min(0).max(5),
  easeFactor: z.number().min(0),
  interval: z.number().min(0),
});

export const ProgressUpsertSchema = z.object({
  userId: UserIdSchema,
  cardId: z.string().min(1, "cardId is required"),
  easeFactor: z.number().min(0),
  reviewCount: z.number().min(0),
  correctStreak: z.number().min(0),
  currentInterval: z.number().int().min(1),
  lastReviewedAt: z.date(),
  nextReviewAt: z.date(),
});

// used for validating review submission input, not the actual review record
export const SubmitReviewSchema = z
  .object({
    cardId: z.string().min(1, "cardId is required"),
    quality: z.number().int().min(0).max(5),
  })
  .meta({ id: "SubmitReview" });

export type ReviewCreateInput = z.infer<typeof ReviewCreateSchema>;
export type ProgressUpsertInput = z.infer<typeof ProgressUpsertSchema>;
export type SubmitReviewInput = z.infer<typeof SubmitReviewSchema>;
